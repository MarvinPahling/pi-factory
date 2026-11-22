import { expect, test } from "bun:test";
import { execFileSync, fork } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function launch(dir, mode = "first") {
	const child = fork(
		new URL("./fixtures/daemon.mjs", import.meta.url),
		[dir, mode],
		{ execPath: "node", stdio: ["ignore", "pipe", "pipe", "ipc"] },
	);
	const messages = [];
	let output = "";
	child.on("message", (m) => messages.push(m));
	child.stderr.on("data", (c) => {
		output += c;
	});
	const exit = new Promise((resolve) =>
		child.on("exit", (code, signal) => resolve({ code, signal })),
	);
	return { child, messages, exit, output: () => output };
}
async function until(fn) {
	for (let i = 0; i < 500; i++) {
		const value = await fn();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("Timed out");
}
function client(path) {
	const socket = connect(path);
	const messages = [];
	let buffer = "";
	socket.on("error", () => {});
	socket.on("data", (chunk) => {
		buffer += chunk;
		let n = buffer.indexOf("\n");
		while (n >= 0) {
			messages.push(JSON.parse(buffer.slice(0, n)));
			buffer = buffer.slice(n + 1);
			n = buffer.indexOf("\n");
		}
	});
	let sequence = 0;
	return {
		socket,
		messages,
		async call(op, fields = {}) {
			const id = String(++sequence);
			socket.write(`${JSON.stringify({ id, op, ...fields })}\n`);
			return until(() => messages.find((m) => m.id === id));
		},
	};
}
test("Node daemon: two late-joining clients, durable steer/follow-up dedup, disconnect, SIGKILL restart and singleton", async () => {
	const dir = await mkdtemp(join(tmpdir(), "md-"));
	const repo = join(dir, "repo");
	const data = join(dir, "data");
	execFileSync("git", ["init", repo]);
	execFileSync("git", [
		"-C",
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"commit",
		"--allow-empty",
		"-m",
		"initial",
	]);
	const runs = [];
	const clients = [];
	try {
		const first = launch(data);
		runs.push(first);
		await until(() => first.messages.find((m) => m.type === "ready"));
		const lockInode = (await stat(join(data, "daemon.lock"))).ino;
		expect((await stat(data)).mode & 0o777).toBe(0o700);
		expect((await stat(join(data, "daemon.sock"))).mode & 0o777).toBe(0o600);
		expect((await stat(join(data, "engine.sqlite"))).mode & 0o777).toBe(0o600);
		const second = launch(data);
		runs.push(second);
		expect((await second.exit).code).toBe(1);
		const a = client(join(data, "daemon.sock"));
		clients.push(a);
		const start = {
			requestId: "start-once",
			repo,
			prompt: "wait",
			model: { provider: "faux", modelId: "faux-1" },
		};
		const admitted = await a.call("start", start);
		expect(admitted.ok).toBe(true);
		const missionId = admitted.result;
		await until(() => first.messages.find((m) => m.type === "busy"));
		const b = client(join(data, "daemon.sock"));
		clients.push(b);
		const wa = await a.call("watch", { missionId });
		const wb = await b.call("watch", { missionId });
		expect(wa.result.viewState).toEqual(wb.result.viewState);
		const input = {
			missionId,
			requestId: "steer-once",
			content: "Use regression tests",
		};
		const steer = await b.call("steer", input);
		expect(steer.ok).toBe(true);
		expect((await a.call("steer", input)).result).toBe(steer.result);
		const follow = {
			missionId,
			requestId: "follow-once",
			content: "Summarize tests",
		};
		const queued = await a.call("followUp", follow);
		expect(queued.ok).toBe(false);
		const waiting = await a.call("start", {
			...start,
			requestId: "cancel-queued",
		});
		const abort = { missionId: waiting.result, requestId: "abort-once" };
		expect((await a.call("abort", abort)).ok).toBe(true);
		await until(() =>
			a.messages.find(
				(m) =>
					m.event === "viewState" &&
					JSON.stringify(m).includes("regression tests"),
			),
		);
		a.socket.destroy();
		b.socket.destroy();
		expect(first.child.exitCode).toBe(null);
		first.child.kill("SIGKILL");
		await first.exit;
		const reopened = launch(data, "reopen");
		runs.push(reopened);
		await until(() => reopened.messages.find((m) => m.type === "ready"));
		let c = client(join(data, "daemon.sock"));
		clients.push(c);
		expect((await stat(join(data, "daemon.lock"))).ino).toBe(lockInode);
		expect((await c.call("start", start)).result).toBe(missionId);
		expect((await c.call("steer", input)).result).toBe(steer.result);
		expect((await c.call("abort", abort)).ok).toBe(true);
		expect(
			(await c.call("status", { missionId: waiting.result })).result.phase,
		).toBe("failed");
		await until(
			async () =>
				(await c.call("status", { missionId })).result?.phase === "done",
		);
		const followup = await c.call("followUp", follow);
		expect(followup.ok).toBe(true);
		expect((await c.call("followUp", follow)).result).toBe(followup.result);
		reopened.child.kill("SIGKILL");
		await reopened.exit;
		c.socket.destroy();
		const third = launch(data, "reopen");
		runs.push(third);
		await until(() => third.messages.find((m) => m.type === "ready"));
		c = client(join(data, "daemon.sock"));
		clients.push(c);
		expect((await c.call("followUp", follow)).result).toBe(followup.result);
		expect((await c.call("abort", abort)).ok).toBe(true);
		await until(
			async () =>
				(await c.call("status", { missionId: followup.result })).result
					?.phase === "done",
		);
		const parent = (await c.call("status", { missionId })).result;
		const child = (await c.call("status", { missionId: followup.result }))
			.result;
		expect(child.parentMissionId).toBe(missionId);
		expect(child.worktree).not.toBe(parent.worktree);
		expect(child.base).toBe(
			execFileSync("git", ["-C", parent.worktree, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim(),
		);
		expect((await c.call("list")).result).toHaveLength(3);
		expect(
			(await c.call("steer", { ...input, requestId: "terminal-new" })).ok,
		).toBe(false);
		await writeFile(join(parent.worktree, "dirty"), "do not touch");
		expect(
			(await c.call("followUp", { ...follow, requestId: "dirty" })).ok,
		).toBe(false);
		const bad = client(join(data, "daemon.sock"));
		clients.push(bad);
		expect((await bad.call("start", { requestId: "bad" })).ok).toBe(false);
		bad.socket.write("not json\n");
		await until(() => bad.socket.destroyed);
		const huge = client(join(data, "daemon.sock"));
		clients.push(huge);
		huge.socket.write("x".repeat(65537));
		await until(() => huge.socket.destroyed);
		third.child.kill("SIGTERM");
		expect((await third.exit).code).toBe(0);
	} finally {
		for (const c of clients) c.socket.destroy();
		for (const r of runs) {
			if (r.child.exitCode === null && r.child.signalCode === null)
				r.child.kill("SIGKILL");
			await r.exit;
		}
		await rm(dir, { recursive: true, force: true });
	}
}, 20000);
test("daemon refuses file/symlink socket collisions without removing them", async () => {
	const dir = await mkdtemp(join(tmpdir(), "md-safe-"));
	try {
		const path = join(dir, "daemon.sock");
		await writeFile(path, "keep");
		const run = launch(dir);
		expect((await run.exit).code).toBe(1);
		expect(await readFile(path, "utf8")).toBe("keep");
		await rm(path);
		await symlink(join(dir, "target"), path);
		const next = launch(dir);
		expect((await next.exit).code).toBe(1);
		expect(
			(await (await import("node:fs/promises")).lstat(path)).isSymbolicLink(),
		).toBe(true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 10000);

test("running mission abort is durable across Node SIGKILL and cannot cancel the next mission", async () => {
	const dir = await mkdtemp(join(tmpdir(), "md-abort-"));
	const repo = join(dir, "repo");
	const data = join(dir, "data");
	execFileSync("git", ["init", repo]);
	execFileSync("git", [
		"-C",
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"commit",
		"--allow-empty",
		"-m",
		"initial",
	]);
	const runs = [];
	const clients = [];
	try {
		const first = launch(data, "abort-crash");
		runs.push(first);
		await until(() => first.messages.find((m) => m.type === "ready"));
		const c = client(join(data, "daemon.sock"));
		clients.push(c);
		const input = {
			requestId: "running",
			repo,
			prompt: "wait",
			model: { provider: "faux", modelId: "faux-1" },
		};
		const id = (await c.call("start", input)).result;
		await until(() => first.messages.find((m) => m.type === "busy"));
		const abort = { missionId: id, requestId: "abort-running" };

		const next = (await c.call("start", { ...input, requestId: "next" }))
			.result;
		c.socket.write(
			`${JSON.stringify({ id: "abort-pending", op: "abort", ...abort })}\n`,
		);
		await until(() => first.messages.find((m) => m.type === "aborting"));
		first.child.kill("SIGKILL");
		await first.exit;
		c.socket.destroy();
		const second = launch(data, "reopen");
		runs.push(second);
		await until(() => second.messages.find((m) => m.type === "ready"));
		const d = client(join(data, "daemon.sock"));
		clients.push(d);
		expect((await d.call("abort", abort)).ok).toBe(true);
		await until(
			async () =>
				(await d.call("status", { missionId: next })).result?.phase === "done",
		);
		const old = (await d.call("status", { missionId: id })).result;
		expect(old.phase).toBe("failed");
		expect(old.abortRequestIds).toEqual(["abort-running"]);
		second.child.kill("SIGTERM");
		expect((await second.exit).code).toBe(0);
	} finally {
		for (const c of clients) c.socket.destroy();
		for (const r of runs) {
			if (r.child.exitCode === null && r.child.signalCode === null)
				r.child.kill("SIGKILL");
			await r.exit;
		}
		await rm(dir, { recursive: true, force: true });
	}
}, 20000);

test("daemon preserves active sockets and rejects symlink storage, lock and data paths", async () => {
	const root = await mkdtemp(join(tmpdir(), "md-collision-"));
	const dir = join(root, "data");
	await mkdir(dir, { mode: 0o700 });
	const path = join(dir, "daemon.sock");
	const server = createServer((s) => s.end());
	try {
		await new Promise((resolve) => server.listen(path, resolve));
		await chmod(path, 0o600);
		const inode = (await stat(path)).ino;
		const live = launch(dir);
		expect((await live.exit).code).toBe(1);
		expect((await stat(path)).ino).toBe(inode);
		await new Promise((resolve) => server.close(resolve));
		const target = join(root, "target");
		await writeFile(target, "keep");
		for (const name of ["daemon.lock", "engine.sqlite"]) {
			await rm(join(dir, name), { force: true });
			await symlink(target, join(dir, name));
			const run = launch(dir);
			expect((await run.exit).code).toBe(1);
			expect(await readFile(target, "utf8")).toBe("keep");
			await rm(join(dir, name));
		}
		const linked = join(root, "linked");
		await symlink(dir, linked);
		const run = launch(linked);
		expect((await run.exit).code).toBe(1);
	} finally {
		if (server.listening) await new Promise((resolve) => server.close(resolve));
		await rm(root, { recursive: true, force: true });
	}
}, 10000);

test("mission waits for queued steer work to be idle before finalizing, including reopen", async () => {
	const dir = await mkdtemp(join(tmpdir(), "md-idle-"));
	const repo = join(dir, "repo");
	const data = join(dir, "data");
	execFileSync("git", ["init", repo]);
	execFileSync("git", [
		"-C",
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"commit",
		"--allow-empty",
		"-m",
		"initial",
	]);
	const runs = [];
	const clients = [];
	try {
		const first = launch(data, "idle-wait");
		runs.push(first);
		await until(() => first.messages.find((m) => m.type === "ready"));
		const c = client(join(data, "daemon.sock"));
		clients.push(c);
		const id = (
			await c.call("start", {
				requestId: "idle",
				repo,
				prompt: "work",
				model: { provider: "faux", modelId: "faux-1" },
			})
		).result;
		await until(() => first.messages.find((m) => m.type === "busy"));
		expect(
			(
				await c.call("steer", {
					missionId: id,
					requestId: "late-steer",
					content: "also tests",
				})
			).ok,
		).toBe(true);
		first.child.send({ release: true });
		await until(() => first.messages.find((m) => m.type === "steer-running"));
		await new Promise((r) => setTimeout(r, 100));
		expect((await c.call("status", { missionId: id })).result.phase).toBe(
			"run",
		);
		first.child.kill("SIGKILL");
		await first.exit;
		c.socket.destroy();
		const second = launch(data, "reopen");
		runs.push(second);
		await until(() => second.messages.find((m) => m.type === "ready"));
		const d = client(join(data, "daemon.sock"));
		clients.push(d);
		await until(
			async () =>
				(await d.call("status", { missionId: id })).result?.phase === "done",
		);
		expect((await d.call("status", { missionId: id })).result.report).toBe(
			"Recovered mission",
		);
		second.child.kill("SIGTERM");
		expect((await second.exit).code).toBe(0);
	} finally {
		for (const c of clients) c.socket.destroy();
		for (const r of runs) {
			if (r.child.exitCode === null && r.child.signalCode === null)
				r.child.kill("SIGKILL");
			await r.exit;
		}
		await rm(dir, { recursive: true, force: true });
	}
}, 20000);
