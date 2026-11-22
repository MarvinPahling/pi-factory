import { expect, test } from "bun:test";
import { execFileSync, fork } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function launch(directory) {
	const child = fork(
		new URL("./fixtures/daemon.mjs", import.meta.url),
		[directory, "first"],
		{
			execPath: "node",
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		},
	);
	const messages = [];
	let output = "";
	child.on("message", (message) => messages.push(message));
	child.stderr.on("data", (chunk) => (output += chunk));
	return { child, messages, output: () => output };
}
async function until(fn, child, output) {
	for (let i = 0; i < 500; i++) {
		const value = fn();
		if (value) return value;
		if (child.exitCode !== null) throw new Error(`daemon exited: ${output()}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out: ${output()}`);
}
function client(path) {
	const socket = connect(path);
	const messages = [];
	let buffer = "";
	socket.on("error", () => {});
	socket.on("data", (chunk) => {
		buffer += chunk;
		let end = buffer.indexOf("\n");
		while (end >= 0) {
			messages.push(JSON.parse(buffer.slice(0, end)));
			buffer = buffer.slice(end + 1);
			end = buffer.indexOf("\n");
		}
	});
	let sequence = 0;
	return {
		socket,
		messages,
		async call(op, fields = {}) {
			const id = String(++sequence);
			socket.write(`${JSON.stringify({ id, op, ...fields })}\n`);
			return until(
				() => messages.find((message) => message.id === id),
				{ exitCode: null },
				() => "",
			);
		},
	};
}

test("valid config prompt and check values are intentionally visible in list/status/watch; diagnostics are not general redaction", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-config-visibility-"));
	const repo = join(dir, "repo");
	const data = join(dir, "data");
	const sentinel = "synthetic-config-value-not-a-secret-83bc";
	const runs = [];
	let socket;
	try {
		execFileSync("git", ["init", repo]);
		await writeFile(
			join(repo, ".missions.toml"),
			`prompt = "${sentinel}"\n[checks]\ncheck = "echo ${sentinel}"\n`,
		);
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", [
			"-C",
			repo,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-m",
			"base",
		]);
		const run = launch(data);
		runs.push(run);
		await until(
			() => run.messages.find((message) => message.type === "ready"),
			run.child,
			run.output,
		);
		const c = client(join(data, "daemon.sock"));
		socket = c.socket;
		const start = await c.call("start", {
			requestId: "config-visibility",
			repo,
			prompt: "wait",
			model: { provider: "faux", modelId: "faux-1" },
		});
		expect(start.ok).toBe(true);
		const missionId = start.result;
		await until(
			() => run.messages.find((message) => message.type === "busy"),
			run.child,
			run.output,
		);
		const list = (await c.call("list")).result.find(
			(mission) => mission.id === missionId,
		);
		const status = (await c.call("status", { missionId })).result;
		const watched = (await c.call("watch", { missionId })).result.mission;
		for (const mission of [list, status, watched]) {
			expect(mission.configSnapshot.status).toBe("valid");
			expect(mission.configSnapshot.config.prompt).toBe(sentinel);
			expect(mission.configSnapshot.config.checks[0].command).toBe(
				`echo ${sentinel}`,
			);
		}
	} finally {
		socket?.destroy();
		for (const run of runs) {
			if (run.child.exitCode === null && run.child.signalCode === null)
				run.child.kill("SIGKILL");
			await new Promise((resolve) => run.child.once("exit", resolve));
		}
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);
