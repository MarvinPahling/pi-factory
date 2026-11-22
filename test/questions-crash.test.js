import { expect, test } from "bun:test";
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function launch(args) {
	const child = fork(
		new URL("./fixtures/questions-crash.mjs", import.meta.url),
		args,
		{
			execPath: "node",
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		},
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

test("SIGKILL while ask_user is parked; post-reopen answer reaches agent exactly once", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-question-crash-"));
	const runs = [];
	try {
		const path = join(directory, "engine.sqlite");
		const first = launch(["first", path]);
		runs.push(first);
		const parked = await message(first, "parked");
		expect(parked.question.state).toBe("pending");
		first.child.kill("SIGKILL");
		expect(await first.exited).toEqual({ code: null, signal: "SIGKILL" });
		const second = launch([
			"reopen",
			path,
			String(parked.conversationId),
			String(parked.submissionId),
			parked.question.id,
		]);
		runs.push(second);
		const answer = await message(second, "answer");
		expect(answer).toMatchObject({
			first: "delivered",
			retry: "duplicate",
			result: { status: "done", answer: "Question answered" },
			question: { state: "answered", answer: "b" },
		});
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
