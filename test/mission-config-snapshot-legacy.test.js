import { expect, test } from "bun:test";
import { execFileSync, fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("SQLite reopen completes a pre-snapshot missiond.mission v1 record without populating its snapshot", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-legacy-config-snapshot-"));
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
	let child;
	let exited;
	try {
		git("init");
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"--allow-empty",
			"-m",
			"base",
		);
		const db = join(dir, "legacy.sqlite");
		child = fork(
			new URL("./fixtures/legacy-mission-v1.mjs", import.meta.url),
			[db, dir, join(dir, "trees")],
			{
				execPath: "node",
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		let output = "";
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		exited = new Promise((resolve) => child.once("exit", resolve));
		const payload = await new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`Timed out: ${output}`)),
				15000,
			);
			child.once("message", (message) => {
				clearTimeout(timer);
				resolve(message);
			});
			child.once("exit", (code) => {
				if (code !== 0) reject(new Error(`Fixture exited ${code}: ${output}`));
			});
		});
		expect(payload.duplicate).toBe(payload.id);
		expect(payload.mission.id).toBe(payload.id);
		expect(payload.mission.phase).toBe("done");
		expect(payload.mission.report).toBe("Legacy record completed");
		expect(Object.hasOwn(payload.mission, "configSnapshot")).toBe(false);
		expect(payload.items).toHaveLength(1);
		expect(Object.hasOwn(payload.items[0], "configSnapshot")).toBe(false);
		expect(await exited).toBe(0);
	} finally {
		if (child && child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		if (child) await exited;
		await rm(dir, { recursive: true, force: true });
	}
});
