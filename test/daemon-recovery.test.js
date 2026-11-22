import { expect, test } from "bun:test";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("scratch supervisor probe proves inherited lock retention and detached fd escape", () => {
	const output = execFileSync(
		"node",
		["scripts/probe-execution-supervisor.mjs"],
		{ encoding: "utf8", timeout: 15000 },
	);
	expect(output).toContain(
		"PASS: external supervisor retains same flock after owner SIGKILL",
	);
	expect(output).toContain(
		"PASS: detached descendant retaining inherited fd also retains flock after supervisor exit",
	);
	expect(output).toContain("LIMITATION PROVEN");
}, 20000);

for (const flag of [
	"--recover-after-unclean-shutdown",
	"--acknowledge-execution-safety",
]) {
	test(`production CLI reports barrier and accepts ${flag} without persisting it`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "md-recovery-cli-"));
		const children = [];
		function start(args) {
			const child = spawn("node", ["src/daemon/main.ts", ...args], {
				env: { ...process.env, MISSIOND_DATA_DIR: directory },
				stdio: ["ignore", "pipe", "pipe"],
			});
			children.push(child);
			const exit = once(child, "exit");
			let stderr = "";
			child.stderr.on("data", (data) => {
				stderr += data;
			});
			return { child, exit, stderr: () => stderr };
		}
		try {
			await writeFile(join(directory, "daemon.lock"), "running\n", {
				mode: 0o600,
			});
			const blocked = start([]);
			expect((await blocked.exit)[0]).toBe(1);
			expect(blocked.stderr()).toContain("--recover-after-unclean-shutdown");
			const recovery = start([flag]);
			const [ready] = await Promise.race([
				once(recovery.child.stdout, "data"),
				recovery.exit.then(() => {
					throw new Error(recovery.stderr());
				}),
			]);
			expect(ready.toString()).toContain("missiond listening");
			recovery.child.kill("SIGTERM");
			expect((await recovery.exit)[0]).toBe(0);
			expect(await readFile(join(directory, "daemon.lock"), "utf8")).toBe(
				"clean-v2\n",
			);
		} finally {
			for (const child of children) {
				if (child.exitCode === null && child.signalCode === null) {
					const exit = once(child, "exit");
					child.kill("SIGKILL");
					await exit;
				}
			}
			await rm(directory, { recursive: true, force: true });
		}
	}, 15000);
}

function launch(directory, mode = "idle", acknowledgment = "") {
	const child = fork(
		new URL("./fixtures/daemon-recovery.mjs", import.meta.url),
		[directory, mode, acknowledgment],
		{ execPath: "node", stdio: ["ignore", "ignore", "pipe", "ipc"] },
	);
	let output = "";
	child.stderr.on("data", (data) => {
		output += data;
	});
	const ready = once(child, "message");
	const exit = once(child, "exit");
	return { child, ready, exit, output: () => output };
}

test("daemon blocks SIGKILL recovery before engine open despite orphan shell; explicit acknowledgment is one-shot; clean restart works", async () => {
	const directory = await mkdtemp(join(tmpdir(), "md-recovery-"));
	const runs = [];
	try {
		const first = launch(directory, "shell");
		runs.push(first);
		await first.ready;
		first.child.kill("SIGKILL");
		await first.exit;
		const blocked = launch(directory);
		runs.push(blocked);
		expect((await blocked.exit)[0]).toBe(1);
		expect(blocked.output()).toContain("Execution safety inspection required");
		expect(await readFile(join(directory, "opens"), "utf8")).toBe("open\n");
		expect(await readFile(join(directory, "daemon.lock"), "utf8")).toBe(
			"running\n",
		);
		// The old shell really survives: refusing to resume prevents concurrent recovery.
		await new Promise((r) => setTimeout(r, 1400));
		expect(await readFile(join(directory, "orphan.txt"), "utf8")).toBe(
			"orphan",
		);
		const recovered = launch(directory, "idle", "acknowledge");
		runs.push(recovered);
		await recovered.ready;
		const duplicate = launch(directory, "idle", "acknowledge");
		runs.push(duplicate);
		expect((await duplicate.exit)[0]).toBe(1);
		recovered.child.kill("SIGTERM");
		expect((await recovered.exit)[0]).toBe(0);
		expect(await readFile(join(directory, "closed"), "utf8")).toBe("closed");
		expect(await readFile(join(directory, "daemon.lock"), "utf8")).toBe(
			"clean-v2\n",
		);
		const clean = launch(directory);
		runs.push(clean);
		await clean.ready;
		clean.child.kill("SIGKILL");
		await clean.exit;
		const blockedAgain = launch(directory);
		runs.push(blockedAgain);
		expect((await blockedAgain.exit)[0]).toBe(1);
		expect(await readFile(join(directory, "opens"), "utf8")).toBe(
			"open\nopen\nopen\n",
		);
	} finally {
		for (const run of runs) {
			run.child.kill("SIGKILL");
			await run.exit;
		}
		await new Promise((r) => setTimeout(r, 1100));
		await rm(directory, { recursive: true, force: true });
	}
}, 15000);

for (const mode of ["fail-open", "fail-close"]) {
	test(`daemon ${mode} leaves recovery barrier`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "md-recovery-fail-"));
		try {
			const failed = launch(directory, mode);
			if (mode === "fail-close") {
				await failed.ready;
				failed.child.kill("SIGTERM");
			}
			expect((await failed.exit)[0]).toBe(mode === "fail-open" ? 1 : 2);
			const next = launch(directory);
			expect((await next.exit)[0]).toBe(1);
			expect(next.output()).toContain("Execution safety inspection required");
			expect(await readFile(join(directory, "opens"), "utf8")).toBe("open\n");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}, 10000);
}

test("legacy storage with empty lock and malformed lifecycle fail closed", async () => {
	for (const [state, storage] of [
		["", "engine.sqlite"],
		["", "engine.sqlite-wal"],
		["", "engine.sqlite-shm"],
		["clean\n", "engine.sqlite"],
		["cle", "engine.sqlite"],
		["unknown\n", "engine.sqlite"],
	]) {
		const directory = await mkdtemp(join(tmpdir(), "md-recovery-legacy-"));
		try {
			await writeFile(join(directory, storage), "legacy");
			await writeFile(join(directory, "daemon.lock"), state, { mode: 0o600 });
			const next = launch(directory);
			expect((await next.exit)[0]).toBe(1);
			expect(next.output()).toContain("Execution safety inspection required");
			expect(await readFile(join(directory, storage), "utf8")).toBe("legacy");
			expect(await readFile(join(directory, "daemon.lock"), "utf8")).toBe(
				state,
			);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
}, 10000);

for (const mode of ["clean-reopen", "same-daemon"]) {
	test(`real engine background writer requires inspection before ${mode} later mission`, () => {
		const output = execFileSync(
			"node",
			["scripts/repro-clean-background-writer.mjs", mode],
			{
				encoding: "utf8",
				timeout: 15000,
			},
		);
		expect(output).toContain(
			`PASS: ${mode}: real background writer cannot overlap later mission without inspection`,
		);
	}, 20000);
}
