import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, unlink } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import fsExt from "fs-ext";
import {
	createMissionModels,
	type Engine,
	type EngineWatch,
	MissionInputError,
	openEngine,
} from "../engine/index.ts";
import {
	MAX_REQUEST_BYTES,
	MAX_RESPONSE_BYTES,
	parseRequest,
	type Request,
} from "../protocol/index.ts";
import { createTelegramBridge } from "./telegram.ts";

const flock = (fd: number) =>
	new Promise<void>((resolve, reject) =>
		fsExt.flock(fd, "exnb", (error) => (error ? reject(error) : resolve())),
	);
export class RecoveryRequiredError extends Error {
	constructor() {
		super(
			"Execution safety inspection required after unclean shutdown or prior mission execution: stop surviving commands/descendants and inspect external effects (including scheduled work), then run once with --acknowledge-execution-safety (legacy: --recover-after-unclean-shutdown). Never configure automatic acknowledgment.",
		);
	}
}
export interface DaemonOptions {
	directory: string;
	/** Operator has stopped old descendants and inspected external effects. Not cleanup. */
	acknowledgeUncleanShutdown?: boolean;
	/** Custom factories must install beforeRun in their engine mission options. */
	open?: (
		path: string,
		beforeRun: (missionId: string) => Promise<boolean>,
	) => Promise<Engine>;
}
async function exists(path: string) {
	try {
		return await lstat(path);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
}
/** A kernel lock is held on a persistent inode; only its owner may recover a stale socket. */
export async function openDaemon(options: DaemonOptions) {
	const directory = resolve(options.directory);
	const socketPath = join(directory, "daemon.sock");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const dir = await lstat(directory);
	if (
		!dir.isDirectory() ||
		dir.isSymbolicLink() ||
		dir.uid !== process.getuid?.()
	)
		throw new Error("Unsafe daemon directory");
	await chmod(directory, 0o700);
	const lock = await open(
		join(directory, "daemon.lock"),
		constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
		0o600,
	);
	async function writeLifecycle(
		state: "running" | "clean-v2" | "execution-uncertain",
	) {
		const marker = `${state}\n`;
		const { bytesWritten } = await lock.write(marker, 0, "utf8");
		if (bytesWritten !== Buffer.byteLength(marker))
			throw new Error("Incomplete daemon lifecycle marker");
		await lock.truncate(bytesWritten);
		await lock.sync();
	}
	let executionOwner: string | undefined;
	let executionBarrier: Promise<void> | undefined;
	const beforeRun = async (missionId: string) => {
		if (executionOwner !== undefined && executionOwner !== missionId)
			return false;
		if (executionOwner === undefined) {
			executionOwner = missionId;
			executionBarrier = writeLifecycle("execution-uncertain");
		}
		await executionBarrier;
		return true;
	};
	let engine: Engine | undefined;
	let telegramBridge: { close(): Promise<void> } | undefined;
	let bound = false;
	const sockets = new Set<Socket>();
	const server = createServer();
	let socketIdentity: { dev: number; ino: number } | undefined;
	async function removeOwnedSocket() {
		const s = await exists(socketPath);
		if (
			s &&
			socketIdentity &&
			s.dev === socketIdentity.dev &&
			s.ino === socketIdentity.ino &&
			s.isSocket()
		)
			await unlink(socketPath);
	}
	try {
		const info = await lock.stat();
		if (
			!info.isFile() ||
			info.uid !== dir.uid ||
			info.nlink !== 1 ||
			(info.mode & 0o077) !== 0
		)
			throw new Error("Unsafe daemon lock");
		await flock(lock.fd);
		const stale = await exists(socketPath);
		if (stale) {
			if (
				!stale.isSocket() ||
				stale.uid !== dir.uid ||
				(stale.mode & 0o077) !== 0
			)
				throw new Error("Unsafe socket collision");
			const active = await new Promise<boolean>((resolve, reject) => {
				const probe = connect(socketPath);
				probe.setTimeout(1000, () => {
					probe.destroy();
					reject(new Error("Socket probe timed out"));
				});
				probe.once("connect", () => {
					probe.destroy();
					resolve(true);
				});
				probe.once("error", (e) => {
					probe.destroy();
					if ((e as NodeJS.ErrnoException).code === "ECONNREFUSED")
						resolve(false);
					else reject(e);
				});
			});
			if (active) throw new Error("Socket already active");
			const current = await lstat(socketPath);
			if (current.ino !== stale.ino || current.dev !== stale.dev)
				throw new Error("Socket changed");
			await unlink(socketPath);
		}
		// Private directory prevents exposure before chmod; all SQLite sidecars inherit private umask in entrypoint.
		const database = join(directory, "engine.sqlite");
		let existingStorage = false;
		for (const name of [database, `${database}-wal`, `${database}-shm`]) {
			const s = await exists(name);
			if (s) existingStorage = true;
			if (s && (!s.isFile() || s.uid !== dir.uid || s.nlink !== 1))
				throw new Error("Unsafe storage file");
			if (s) await chmod(name, 0o600);
		}
		const lifecycle = await lock.readFile("utf8");
		const fresh = lifecycle === "" && !existingStorage;
		if (
			!fresh &&
			lifecycle !== "clean-v2\n" &&
			!options.acknowledgeUncleanShutdown
		)
			throw new RecoveryRequiredError();
		// Persist intent before any engine open can recover/schedule external work.
		await writeLifecycle("running");
		const directoryHandle = await open(directory, constants.O_RDONLY);
		try {
			await directoryHandle.sync();
		} finally {
			await directoryHandle.close();
		}
		engine = await (
			options.open ??
			((path, beforeRun) =>
				openEngine({
					models: createMissionModels(),
					storage: { kind: "sqlite", path },
					missions: { beforeRun },
				}))
		)(database, beforeRun);
		for (const name of [database, `${database}-wal`, `${database}-shm`])
			if (await exists(name)) await chmod(name, 0o600);
		try {
			telegramBridge = await createTelegramBridge({ directory, engine });
		} catch {
			/* invalid Telegram setup disables only this bridge */
		}
		const ownedEngine = engine;
		server.on("connection", (socket) => {
			if (sockets.size >= 64) {
				socket.destroy();
				return;
			}
			sockets.add(socket);
			let buffer = Buffer.alloc(0);
			let pending = 0;
			let chain = Promise.resolve();
			let watch: EngineWatch | undefined;
			const send = (message: unknown) => {
				const frame = `${JSON.stringify(message)}\n`;
				if (
					Buffer.byteLength(frame) > MAX_RESPONSE_BYTES ||
					socket.writableLength + Buffer.byteLength(frame) > MAX_RESPONSE_BYTES
				) {
					socket.destroy();
					return;
				}
				if (!socket.destroyed) socket.write(frame);
			};
			socket.on("error", () => {});
			socket.on("close", () => {
				sockets.delete(socket);
				void watch?.stop();
			});
			socket.setTimeout(120000, () => {
				if (!watch) socket.destroy();
			});
			async function handle(line: Buffer) {
				let raw: unknown;
				try {
					raw = JSON.parse(
						new TextDecoder("utf-8", { fatal: true }).decode(line),
					);
				} catch {
					socket.destroy();
					return;
				}
				let req: Request;
				try {
					req = parseRequest(raw);
				} catch {
					send({
						id:
							typeof (raw as { id?: unknown })?.id === "string"
								? (raw as { id: string }).id.slice(0, 128)
								: "",
						ok: false,
						error: "Invalid request",
					});
					return;
				}
				try {
					let result: unknown;
					if (req.op === "list") result = await ownedEngine.missions.list();
					else if (req.op === "start")
						result = await ownedEngine.missions.start({
							requestId: req.requestId ?? "",
							repo: req.repo ?? "",
							prompt: req.prompt ?? "",
							model: req.model,
						});
					else if (req.op === "unwatch") {
						await watch?.stop();
						watch = undefined;
						result = null;
					} else if (req.op === "answer") {
						result = await ownedEngine.answerQuestion(
							req.questionId ?? "",
							req.answer ?? "",
						);
					} else if (req.op === "questions") {
						const mission = (await ownedEngine.missions.list()).find(
							(m) => m.id === req.missionId,
						);
						if (!mission) throw new Error("Unknown mission");
						if (mission.conversationId === null)
							throw new Error("Mission conversation not ready");
						result = await ownedEngine.questions(mission.conversationId);
					} else {
						const mission = (await ownedEngine.missions.list()).find(
							(m) => m.id === req.missionId,
						);
						if (!mission) throw new Error("Unknown mission");
						if (req.op === "status") result = mission;
						else if (req.op === "abort") {
							await ownedEngine.missions.abort(mission.id, req.requestId ?? "");
							result = null;
						} else if (req.op === "followUp") {
							result = await ownedEngine.missions.followUp(
								mission.id,
								req.requestId ?? "",
								req.content ?? "",
							);
						} else {
							if (mission.conversationId === null)
								throw new Error("Mission conversation not ready");
							if (req.op === "watch") {
								await watch?.stop();
								const acquired = await ownedEngine.watch(
									mission.conversationId,
								);
								watch = acquired;
								if (socket.destroyed) {
									await acquired.stop();
									return;
								}
								send({
									id: req.id,
									ok: true,
									result: { mission, viewState: acquired.value },
								});
								acquired.start((viewState, ops) => {
									send({
										event: "viewState",
										id: req.id,
										missionId: mission.id,
										viewState,
										ops,
									});
								});
								return;
							}
							result = await ownedEngine.submit(mission.conversationId, {
								content: req.content ?? "",
								requestId: `client:${req.requestId}`,
								whenBusy: "steer",
								whenIdle: "reject",
							});
						}
					}
					send({ id: req.id, ok: true, result });
				} catch (error) {
					send({
						id: req.id,
						ok: false,
						error:
							error instanceof MissionInputError
								? error.message
								: "Operation failed; check mission state and daemon configuration",
					});
				}
			}
			socket.on("data", (chunk) => {
				buffer = Buffer.concat([buffer, chunk]);
				let newline = buffer.indexOf(10);
				while (newline >= 0) {
					if (newline > MAX_REQUEST_BYTES || ++pending > 32) {
						socket.destroy();
						return;
					}
					const line = buffer.subarray(0, newline);
					buffer = buffer.subarray(newline + 1);
					newline = buffer.indexOf(10);
					chain = chain
						.then(async () => {
							if (!socket.destroyed) await handle(line);
						})
						.catch(() => {
							socket.destroy();
						})
						.finally(() => {
							pending--;
						});
				}
				if (buffer.length > MAX_REQUEST_BYTES) socket.destroy();
			});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => {
				server.off("error", reject);
				resolve();
			});
		});
		bound = true;
		socketIdentity = await lstat(socketPath);
		await chmod(socketPath, 0o600);
		let closed = false;
		return {
			socketPath,
			async close() {
				if (closed) return;
				closed = true;
				for (const s of sockets) s.destroy();
				await telegramBridge?.close();
				await new Promise<void>((resolve, reject) =>
					server.close((e) => (e ? reject(e) : resolve())),
				);
				await ownedEngine.close();
				await removeOwnedSocket();
				if (executionOwner === undefined) await writeLifecycle("clean-v2");
				await lock.close();
			},
		};
	} catch (error) {
		for (const s of sockets) s.destroy();
		await telegramBridge?.close();
		if (bound) await new Promise<void>((r) => server.close(() => r()));
		await engine?.close();
		await removeOwnedSocket();
		await lock.close();
		throw error;
	}
}
