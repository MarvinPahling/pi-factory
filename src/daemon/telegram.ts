import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Engine } from "../engine/index.ts";
import type { Question } from "../engine/questions.ts";

const exec = promisify(execFile);
type Config = { allowedUserId: number };
type Fetch = typeof fetch;
type TgSender = { id?: unknown };
type TgChat = { id?: unknown; type?: unknown };
type TgMessage = { from?: TgSender; chat?: TgChat; text?: unknown };
type TgCallback = {
	from?: TgSender;
	message?: TgMessage;
	data?: unknown;
	id?: unknown;
};
type TgUpdate = {
	update_id?: number;
	message?: TgMessage;
	callback_query?: TgCallback;
};
type AuthorizedUpdate = { message: TgMessage } | { callback: TgCallback };
export type TelegramBridgeOptions = {
	directory: string;
	engine: Engine;
	fetch?: Fetch;
	token?: string;
	allowedUserId?: number;
	keychain?: (account: string) => Promise<string | undefined>;
	delay?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export async function readTelegramConfig(
	file: string,
): Promise<Config | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error("Unsafe Telegram configuration");
	}
	try {
		const info: Stats = await handle.stat();
		if (
			!info.isFile() ||
			info.uid !== process.getuid?.() ||
			(info.mode & 0o7777) !== 0o600 ||
			info.nlink !== 1 ||
			info.size > 4096
		)
			throw new Error("Unsafe Telegram configuration");
		let parsed: unknown;
		try {
			parsed = JSON.parse(await handle.readFile("utf8"));
		} catch {
			throw new Error("Invalid Telegram configuration");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			throw new Error("Invalid Telegram configuration");
		const value = parsed as Record<string, unknown>;
		if (
			Object.keys(value).length !== 1 ||
			typeof value.allowedUserId !== "number" ||
			!Number.isSafeInteger(value.allowedUserId) ||
			value.allowedUserId <= 0
		)
			throw new Error("Invalid Telegram configuration");
		return { allowedUserId: value.allowedUserId };
	} finally {
		await handle.close();
	}
}

export async function readKeychainToken(account = userInfo().username) {
	try {
		const { stdout } = await exec(
			"security",
			[
				"find-generic-password",
				"-w",
				"-s",
				"missiond-telegram-token",
				"-a",
				account,
			],
			{ encoding: "utf8", timeout: 5000 },
		);
		const token = stdout.trim();
		return token || undefined;
	} catch {
		return undefined;
	}
}

// Only access sender/chat metadata here. In particular, never inspect text or callback_data
// until this check succeeds (Telegram updates are untrusted input).
export function authenticated(
	update: TgUpdate,
	allowedUserId: number,
): AuthorizedUpdate | undefined {
	const message = update.message;
	if (message) {
		const senderId = message.from?.id;
		const chat = message.chat;
		if (senderId !== allowedUserId || chat?.type !== "private")
			return undefined;
		return { message };
	}
	const callback = update.callback_query;
	if (callback) {
		const senderId = callback.from?.id;
		const chat = callback.message?.chat;
		if (senderId !== allowedUserId || chat?.type !== "private")
			return undefined;
		return { callback };
	}
	return undefined;
}

function updateRequestId(updateId: number) {
	const bytes = createHash("sha256")
		.update(`missiond-telegram:${updateId}`)
		.digest()
		.subarray(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function defaultDelay(ms: number, signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

export async function createTelegramBridge(options: TelegramBridgeOptions) {
	const config =
		options.allowedUserId === undefined
			? await readTelegramConfig(join(options.directory, "telegram.json"))
			: { allowedUserId: options.allowedUserId };
	// Missing config disables the bridge without probing Keychain.
	if (!config) return { enabled: false, close: async () => {} };
	const token =
		options.token ??
		(await (options.keychain ?? readKeychainToken)(userInfo().username));
	if (!token) return { enabled: false, close: async () => {} };
	if (!Number.isSafeInteger(config.allowedUserId) || config.allowedUserId <= 0)
		throw new Error("Invalid Telegram allowlist");
	const fetcher = options.fetch ?? fetch;
	const abort = new AbortController();
	const api = async (method: string, body: Record<string, unknown>) => {
		const response = await fetcher(
			`https://api.telegram.org/bot${token}/${method}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: abort.signal,
			},
		);
		if (!response.ok) throw new Error("Telegram request failed");
		const json = (await response.json()) as { ok?: boolean; result?: unknown };
		if (!json.ok) throw new Error("Telegram request failed");
		return json.result;
	};
	const sendOnce = async (
		key: string,
		chatId: number,
		text: string,
		markup?: unknown,
	) => {
		if (!(await options.engine.telegram.reserveSend(key))) return;
		try {
			await api("sendMessage", {
				chat_id: chatId,
				text,
				...(markup ? { reply_markup: markup } : {}),
			});
		} catch {
			/* reservation deliberately remains: Telegram has no idempotency key; a crash/failure can lose a send */
		}
	};
	const answerUpdate = async (update: TgUpdate) => {
		const authorized = authenticated(update, config.allowedUserId);
		if (!authorized) return;
		if ("message" in authorized) {
			const message = authorized.message;
			const id = update.update_id;
			if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
			const chatId = message.chat?.id;
			if (typeof chatId !== "number" || !Number.isSafeInteger(chatId)) return;
			const text = message.text;
			if (typeof text !== "string") return;
			const bound = await options.engine.telegram.freeTextQuestion();
			if (bound && !text.startsWith("/")) {
				let pending = false;
				for (const mission of await options.engine.missions.list()) {
					if (mission.conversationId === null) continue;
					const q = (
						await options.engine.questions(mission.conversationId)
					).find((item) => item.id === bound);
					if (q) {
						pending = q.state === "pending";
						break;
					}
				}
				if (pending) {
					const result = await options.engine.answerTelegramQuestion(
						bound,
						text,
					);
					await options.engine.telegram.bindFreeTextQuestion(undefined);
					await sendOnce(
						`answer:${id}`,
						chatId,
						result === "delivered" ? "Answer received." : `Answer ${result}.`,
					);
					return;
				}
				await options.engine.telegram.bindFreeTextQuestion(undefined);
			}
			const match = /^\/mission\s+([^\s]+)\s*\n([\s\S]+)$/u.exec(text);
			if (!match || !isAbsolute(match[1] ?? "")) return;
			try {
				const mission = await options.engine.missions.start({
					requestId: updateRequestId(id),
					repo: match[1],
					prompt: match[2].trim(),
				});
				await sendOnce(`intake:${id}`, chatId, `Mission accepted: ${mission}`);
			} catch {
				await sendOnce(
					`intake-error:${id}`,
					chatId,
					"Mission intake failed; inspect daemon status.",
				);
			}
			return;
		}
		const callback = authorized.callback;
		const callbackData = callback.data;
		const chatId = callback.message?.chat?.id;
		const callbackId = callback.id;
		if (
			typeof callbackData !== "string" ||
			typeof chatId !== "number" ||
			!Number.isSafeInteger(chatId) ||
			typeof callbackId !== "string"
		)
			return;
		if (callbackData.startsWith("free:")) {
			const questionId = callbackData.slice(5);
			let pending = false;
			for (const mission of await options.engine.missions.list()) {
				if (mission.conversationId === null) continue;
				const q = (await options.engine.questions(mission.conversationId)).find(
					(item) => item.id === questionId,
				);
				if (q) {
					pending = q.state === "pending";
					break;
				}
			}
			if (!pending) return;
			await options.engine.telegram.bindFreeTextQuestion(questionId);
			try {
				await api("answerCallbackQuery", {
					callback_query_id: callbackId,
					text: "Send your answer as a message.",
				});
			} catch {
				// Callback acknowledgments are advisory; the durable binding is handled.
			}
			await sendOnce(
				`free-prompt:${questionId}`,
				chatId,
				"Type your answer in a message.",
			);
			return;
		}
		const match = /^(q-[0-9]+):(\d+)$/u.exec(callbackData);
		if (!match) return;
		const questionId = match[1];
		const indexText = match[2];
		if (questionId === undefined || indexText === undefined) return;
		const index = Number(indexText);
		let question: Question | undefined;
		for (const mission of await options.engine.missions.list()) {
			if (mission.conversationId === null) continue;
			question = (await options.engine.questions(mission.conversationId)).find(
				(item) => item.id === questionId,
			);
			if (question) break;
		}
		const answer = question?.options[index];
		if (!question || !Number.isSafeInteger(index) || answer === undefined)
			return;
		const result = await options.engine.answerQuestion(questionId, answer);
		try {
			await api("answerCallbackQuery", {
				callback_query_id: callbackId,
				text: result === "delivered" ? "Answer received." : `Answer ${result}.`,
			});
		} catch {}
	};
	const notify = async () => {
		const missions = await options.engine.missions.list();
		const questions = new Map<
			string,
			{ question: string; options: string[] }
		>();
		for (const mission of missions) {
			if (
				mission.phase !== "queued" &&
				mission.phase !== "prepare" &&
				mission.phase !== "run" &&
				mission.phase !== "commit" &&
				mission.phase !== "done" &&
				mission.phase !== "failed"
			)
				continue;
			await sendOnce(
				`mission:${mission.id}:${mission.phase}`,
				config.allowedUserId,
				`Mission ${mission.id}: ${mission.phase}${mission.report ? `\n${mission.report.slice(0, 3000)}` : ""}`,
			);
			if (mission.conversationId === null) continue;
			for (const q of await options.engine.questions(mission.conversationId))
				if (q.state === "pending") questions.set(q.id, q);
		}
		for (const [id, q] of questions) {
			const inline_keyboard = [
				...q.options.map((answer, index) => [
					{
						text: answer.slice(0, 64),
						callback_data: `${id}:${index}`,
					},
				]),
				[{ text: "Type something", callback_data: `free:${id}`.slice(0, 64) }],
			];
			await sendOnce(`question:${id}`, config.allowedUserId, q.question, {
				inline_keyboard,
			});
		}
	};
	const run = async () => {
		while (!abort.signal.aborted) {
			try {
				const offset = await options.engine.telegram.offset();
				const updates = (await api("getUpdates", {
					offset,
					timeout: 20,
					allowed_updates: ["message", "callback_query"],
				})) as TgUpdate[];
				for (const update of updates ?? []) {
					await answerUpdate(update);
					if (
						typeof update.update_id === "number" &&
						Number.isSafeInteger(update.update_id)
					)
						await options.engine.telegram.setOffset(update.update_id + 1);
				}
				await notify();
			} catch {
				if (!abort.signal.aborted)
					await (options.delay ?? defaultDelay)(1000, abort.signal);
			}
		}
	};
	const running = run();
	return {
		enabled: true,
		close: async () => {
			abort.abort();
			await running;
		},
	};
}
