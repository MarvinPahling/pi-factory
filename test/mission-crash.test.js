import { expect, test } from "bun:test";
import { execFileSync, fork } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function launch(args) {
	const child = fork(
		new URL("./fixtures/mission-crash.mjs", import.meta.url),
		args,
		{ execPath: "node", stdio: ["ignore", "pipe", "pipe", "ipc"] },
	);
	const messages = [];
	let output = "";
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});
	child.on("message", (message) => messages.push(message));
	const exited = new Promise((resolve) =>
		child.once("exit", (code, signal) => resolve({ code, signal })),
	);
	return { child, messages, exited, output: () => output };
}
async function message(run, type) {
	for (let i = 0; i < 500; i++) {
		const found = run.messages.find((item) => item.type === type);
		if (found) return found;
		if (run.child.exitCode !== null) break;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Missing ${type}: ${run.output()}`);
}

for (const [configName, configSource, expectedStatus] of [
	["invalid", 'password = "synthetic-sentinel-config-7f4a"', "invalid"],
	["missing", undefined, "missing"],
]) {
	test(`${configName} config snapshot survives SIGKILL, branch-and-report continuation and terminal reopen`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "missiond-invalid-config-crash-"));
		const runs = [];
		const git = (...args) =>
			execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
		try {
			git("init");
			git("config", "user.name", "Test");
			git("config", "user.email", "test@example.invalid");
			if (configSource !== undefined)
				await writeFile(join(dir, ".missions.toml"), configSource);
			git("add", ".");
			git("commit", "--allow-empty", "-m", `${configName} config base`);
			const args = [join(dir, "state.sqlite"), dir, join(dir, "trees")];
			const first = launch(["first", ...args]);
			runs.push(first);
			const admitted = await message(first, "admitted");
			await message(first, "interrupted");
			first.child.kill("SIGKILL");
			expect((await first.exited).signal).toBe("SIGKILL");
			const second = launch(["reopen", ...args]);
			runs.push(second);
			const reopenedAdmission = await message(second, "admitted");
			expect(reopenedAdmission.id).toBe(admitted.id);
			const completed = await message(second, "report");
			expect(completed.mission.phase).toBe("done");
			expect(completed.mission.report).toBe("Recovered mission report");
			expect(completed.mission.configSnapshot.status).toBe(expectedStatus);
			if (expectedStatus === "invalid") {
				expect(completed.mission.configSnapshot.diagnostic).not.toContain(
					"synthetic-sentinel-config-7f4a",
				);
				expect(completed.mission.configSnapshot.diagnostic).toBe(
					"Configuration is invalid (unsupported or malformed .missions.toml).",
				);
			}
			const third = launch(["reopen", ...args]);
			runs.push(third);
			const terminal = await message(third, "report");
			expect(terminal.mission).toEqual(completed.mission);
			expect(terminal.items).toHaveLength(1);
			expect((await third.exited).code).toBe(0);
		} finally {
			for (const run of runs) {
				if (run.child.exitCode === null && run.child.signalCode === null)
					run.child.kill("SIGKILL");
				await run.exited;
			}
			await rm(dir, { recursive: true, force: true });
		}
	}, 15000);
}

test("mission survives actual Node SIGKILL after a coding write; duplicate IDs and dirty checkout preserved", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-mission-crash-"));
	const runs = [];
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
	try {
		git("init");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.invalid");
		await writeFile(join(dir, "user.txt"), "original");
		await writeFile(
			join(dir, ".missions.toml"),
			'[checks]\ntest = "bun test"\n',
		);
		git("add", ".");
		git("commit", "-m", "base");
		const head = git("rev-parse", "HEAD");
		await writeFile(join(dir, "user.txt"), "dirty");
		await writeFile(join(dir, ".missions.toml"), 'secret = "dirty checkout"');
		const args = [join(dir, "state.sqlite"), dir, join(dir, "trees")];
		const first = launch(["first", ...args]);
		runs.push(first);
		const admitted = await message(first, "admitted");
		expect(admitted.duplicate).toBe(admitted.id);
		const accepted = await message(first, "interrupted");
		first.child.kill("SIGKILL");
		expect((await first.exited).signal).toBe("SIGKILL");
		const second = launch(["reopen", ...args]);
		runs.push(second);
		expect((await message(second, "admitted")).id).toBe(admitted.id);
		const { mission, items, steering, newSteeringRejected } = await message(
			second,
			"report",
		);
		expect(steering).toBe(accepted.steering);
		expect(newSteeringRejected).toBe(true);
		expect(items).toHaveLength(1);
		expect(mission.phase).toBe("done");
		expect(mission.report).toBe("Recovered mission report");
		expect(mission.configSnapshot).toEqual({
			status: "valid",
			config: {
				target: "main",
				checks: [{ name: "test", command: "bun test" }],
				budgets: { wallTimeMs: 7_200_000, reviewRounds: 2 },
				prompt: "",
				mcp: [],
				models: {},
			},
		});
		expect(await readFile(join(mission.worktree, "result.txt"), "utf8")).toBe(
			"crash durable\n",
		);
		expect(await readFile(join(dir, "user.txt"), "utf8")).toBe("dirty");
		expect(git("rev-parse", "HEAD")).toBe(head);
		expect(
			execFileSync(
				"git",
				["-C", mission.worktree, "rev-list", "--count", `${head}..HEAD`],
				{ encoding: "utf8" },
			).trim(),
		).toBe("1");
		expect((await second.exited).code).toBe(0);
		const third = launch(["reopen", ...args]);
		runs.push(third);
		const completed = await message(third, "report");
		expect(completed.mission).toEqual(mission);
		expect(completed.steering).toBe(accepted.steering);
		expect(completed.newSteeringRejected).toBe(true);
		expect(completed.items).toHaveLength(1);
		expect((await third.exited).code).toBe(0);
	} finally {
		for (const run of runs) {
			if (run.child.exitCode === null && run.child.signalCode === null)
				run.child.kill("SIGKILL");
			await run.exited;
		}
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);
