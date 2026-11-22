import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadExtensions } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";

const dir = await mkdtemp(join(tmpdir(), "md-pi-loader-"));
const runs = [];
const extensions = [];
async function until(fn) {
	for (let i = 0; i < 600; i++) {
		const value = await fn();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("Timed out");
}
async function launch(mode) {
	const child = fork(
		new URL("./daemon.mjs", import.meta.url),
		[join(dir, "data"), mode],
		{ stdio: ["ignore", "ignore", "pipe", "ipc"] },
	);
	const messages = [];
	child.on("message", (m) => messages.push(m));
	const exit = new Promise((r) => child.on("exit", r));
	runs.push({ child, exit });
	await until(() => messages.some((m) => m.type === "ready"));
	return { child, exit, messages };
}
async function load(path) {
	const loaded = await loadExtensions([join(path, "index.ts")], process.cwd());
	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.extensions.length, 1);
	const extension = loaded.extensions[0];
	extensions.push(extension);
	const messages = [],
		widgets = [],
		statuses = [];
	const ctx = {
		cwd: join(dir, "repo"),
		hasUI: true,
		ui: {
			notify: (text, type) => messages.push({ text, type }),
			setWidget: (_key, value) => widgets.push(value),
			setStatus: (_key, value) => statuses.push(value),
		},
	};
	return {
		messages,
		widgets,
		statuses,
		async command(args) {
			const before = messages.length;
			await extension.commands.get("mission").handler(args, ctx);
			const msg = messages[before];
			assert.notEqual(msg?.type, "error", msg?.text);
			return msg?.text;
		},
	};
}
try {
	const path = join(dir, "missiond");
	await symlink(resolve("extention/src"), path, "dir");
	execFileSync("git", ["init", join(dir, "repo")]);
	execFileSync("git", [
		"-C",
		join(dir, "repo"),
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"commit",
		"--allow-empty",
		"-m",
		"initial",
	]);
	process.env.MISSIOND_DATA_DIR = join(dir, "data");
	const first = await launch("client-first");
	const a = await load(path),
		b = await load(path);
	assert.match(await a.command("help"), /follow-up/);
	const id = JSON.parse(
		await a.command("start --request-id start-once Build tests"),
	);
	assert.equal(
		JSON.parse(await b.command("start --request-id start-once Build tests")),
		id,
	);
	await until(() => first.messages.some((m) => m.type === "busy"));
	await a.command(`attach ${id}`);
	await b.command(`attach ${id}`);
	await until(() => a.widgets.length && b.widgets.length);
	assert.deepEqual(a.widgets[0], b.widgets[0]);
	await b.command(`steer ${id} Add regression tests`);
	first.child.kill("SIGKILL");
	await first.exit;
	const second = await launch("client-reopen");
	await until(
		() => a.statuses.filter((s) => s?.includes(": attached")).length >= 2,
	);
	await until(
		async () => JSON.parse(await a.command(`status ${id}`)).phase === "done",
	);
	const follow = JSON.parse(
		await a.command(`follow-up --request-id follow-once ${id} Explain result`),
	);
	assert.notEqual(follow, id);
	await b.command(`abort ${follow}`);
	assert.equal(JSON.parse(await a.command("list")).length, 2);
	for (const extension of extensions)
		for (const handler of extension.handlers.get("session_shutdown"))
			await handler({}, {});
	assert.equal(a.widgets.at(-1), undefined);
	assert.equal(second.child.exitCode, null);
	console.log(
		"Pi extension loaded and cleaned up; two clients, commands, SIGKILL/reconnect passed",
	);
} finally {
	for (const extension of extensions)
		for (const handler of extension.handlers.get("session_shutdown"))
			await handler({}, {});
	for (const { child, exit } of runs) {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await exit;
	}
	await rm(dir, { recursive: true, force: true });
}
