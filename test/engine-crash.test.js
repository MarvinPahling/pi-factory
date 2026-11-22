import { expect, test } from "bun:test";
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function launch(args) {
	const child = fork(
		new URL("./fixtures/engine-crash.mjs", import.meta.url),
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

test("Node SQLite survives SIGKILL mid-tool and reopens with one input and a recovered answer", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-crash-"));
	const runs = [];
	try {
		const path = join(directory, "nested", "engine.sqlite");
		const first = launch(["first", path]);
		runs.push(first);
		const admitted = await message(first, "admitted");
		const interrupted = await message(first, "tool");
		first.child.kill("SIGKILL");
		expect(await first.exited).toEqual({ code: null, signal: "SIGKILL" });
		const second = launch([
			"reopen",
			path,
			String(admitted.conversationId),
			String(admitted.submissionId),
		]);
		runs.push(second);
		const recovered = await message(second, "tool");
		expect(recovered).toEqual(interrupted);
		const answer = await message(second, "answer");
		expect(answer.result).toEqual({
			status: "done",
			answer: "Recovered answer",
		});
		expect(answer.duplicate).toBe(admitted.submissionId);
		expect(
			answer.value.entries.filter((entry) => entry.kind === "pi.user"),
		).toHaveLength(1);
		expect(JSON.stringify(answer.value)).toContain("Tool recovered");
		expect(await second.exited).toEqual({ code: 0, signal: null });
	} finally {
		for (const run of runs) {
			if (run.child.exitCode === null && run.child.signalCode === null)
				run.child.kill("SIGKILL");
			await run.exited;
		}
		await rm(directory, { recursive: true, force: true });
	}
}, 15000);
