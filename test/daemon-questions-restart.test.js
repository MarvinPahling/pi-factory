import { expect, test } from "bun:test";
import { execFileSync, fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function launch(directory, mode) {
	const child = fork(
		new URL("./fixtures/daemon-questions-restart.mjs", import.meta.url),
		[directory, mode],
		{ execPath: "node", stdio: ["ignore", "pipe", "pipe", "ipc"] },
	);
	const messages = [];
	let output = "";
	child.on("message", (message) => messages.push(message));
	child.stdout.on("data", (chunk) => (output += chunk));
	child.stderr.on("data", (chunk) => (output += chunk));
	const exit = new Promise((resolve) =>
		child.once("exit", (code, signal) => resolve({ code, signal })),
	);
	return { child, messages, exit, output: () => output };
}
async function message(run, type) {
	for (let i = 0; i < 1000; i++) {
		const found = run.messages.find((item) => item.type === type);
		if (found) return found;
		if (run.child.exitCode !== null) break;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Missing ${type}: ${run.output()}`);
}
async function request(socketPath, request) {
	const socket = connect(socketPath);
	let buffer = "";
	try {
		return await new Promise((resolve, reject) => {
			socket.on("error", reject);
			socket.on("data", (chunk) => {
				buffer += chunk.toString();
				const newline = buffer.indexOf("\n");
				if (newline < 0) return;
				const response = JSON.parse(buffer.slice(0, newline));
				if (response.id === request.id) resolve(response);
			});
			socket.once("connect", () =>
				socket.write(`${JSON.stringify(request)}\n`),
			);
		});
	} finally {
		socket.destroy();
	}
}
async function eventually(callback) {
	for (let i = 0; i < 500; i++) {
		const result = await callback();
		if (result) return result;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Timed out waiting for daemon socket result");
}

test("real daemon socket answer survives SIGKILL/reopen and delivers one result to parked ask_user", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-question-daemon-"));
	const repo = join(directory, "repo");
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
	try {
		const first = launch(join(directory, "data"), "first");
		runs.push(first);
		await message(first, "ready");
		const startId = crypto.randomUUID();
		const started = await request(join(directory, "data", "daemon.sock"), {
			id: startId,
			op: "start",
			requestId: crypto.randomUUID(),
			repo,
			prompt: "Ask me a question and stop until I answer.",
			model: { provider: "faux", modelId: "faux-1" },
		});
		expect(started.ok).toBe(true);
		const parked = await message(first, "parked");
		expect(parked.question).toMatchObject({ state: "pending" });
		first.child.kill("SIGKILL");
		expect(await first.exit).toEqual({ code: null, signal: "SIGKILL" });

		const reopened = launch(join(directory, "data"), "reopen");
		runs.push(reopened);
		const ready = await message(reopened, "ready");
		const restoredParked = await message(reopened, "parked");
		expect(restoredParked.question).toMatchObject({
			id: parked.question.id,
			state: "pending",
		});
		const socketPath = ready.socketPath;
		const listed = await request(socketPath, {
			id: crypto.randomUUID(),
			op: "list",
		});
		expect(listed.ok).toBe(true);
		expect(listed.result).toContainEqual(
			expect.objectContaining({ id: started.result }),
		);
		const questions = await request(socketPath, {
			id: crypto.randomUUID(),
			op: "questions",
			missionId: started.result,
		});
		expect(questions.result).toContainEqual(
			expect.objectContaining({ id: parked.question.id, state: "pending" }),
		);
		const answerId = crypto.randomUUID();
		const answer = {
			id: answerId,
			op: "answer",
			questionId: parked.question.id,
			answer: "b",
		};
		expect(await request(socketPath, answer)).toMatchObject({
			id: answerId,
			ok: true,
			result: "delivered",
		});
		expect(await request(socketPath, answer)).toMatchObject({
			id: answerId,
			ok: true,
			result: "duplicate",
		});
		const answered = await eventually(async () => {
			const response = await request(socketPath, {
				id: crypto.randomUUID(),
				op: "questions",
				missionId: started.result,
			});
			return response.result?.find(
				(question) => question.id === parked.question.id,
			)?.state === "answered"
				? response.result.find((question) => question.id === parked.question.id)
				: undefined;
		});
		expect(answered).toMatchObject({ state: "answered", answer: "b" });
		const watched = await request(socketPath, {
			id: crypto.randomUUID(),
			op: "watch",
			missionId: started.result,
		});
		expect(watched.ok).toBe(true);
		const transcript = JSON.stringify(watched.result.viewState);
		expect(transcript.match(/User answered: b/g)).toHaveLength(1);
	} finally {
		for (const run of runs) {
			if (run.child.exitCode === null && run.child.signalCode === null)
				run.child.kill("SIGKILL");
			await run.exit;
		}
		await rm(directory, { recursive: true, force: true });
	}
}, 30000);
