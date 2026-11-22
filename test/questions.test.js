import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../src/engine/index.ts";
import { appendQuestionAssumptions } from "../src/engine/questions.ts";

const model = { provider: "faux", modelId: "faux-1" };
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check, attempts = 1000) {
	for (let i = 0; i < attempts; i++) {
		if (await check()) return;
		await tick();
	}
	throw new Error("condition not reached");
}
function models(responses) {
	const provider = fauxProvider();
	const result = createModels();
	result.setProvider(provider.provider);
	provider.setResponses(responses);
	return result;
}
const ask = (timeoutMs = 60000) =>
	fauxAssistantMessage(
		fauxToolCall("ask_user", {
			question: "Which option?",
			options: ["a", "b"],
			recommended: "a",
			timeoutMs,
		}),
		{ stopReason: "toolUse" },
	);

test("question answer after SQLite reopen wakes the parked agent once; competing answers are first-wins", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-question-"));
	const path = join(directory, "engine.sqlite");
	let engine = await openEngine({
		storage: { kind: "sqlite", path },
		models: models([ask()]),
	});
	let submission;
	let conversation;
	try {
		conversation = await engine.start({ model });
		submission = await engine.submit(conversation, { content: "Ask me" });
		await until(async () => (await engine.questions(conversation)).length > 0);
		const question = (await engine.questions(conversation))[0];
		expect(question).toMatchObject({ state: "pending", recommended: "a" });
		await engine.close();
		engine = await openEngine({
			storage: { kind: "sqlite", path },
			models: models([fauxAssistantMessage("Answer received")]),
		});
		const [first, second] = await Promise.all([
			engine.answerQuestion(question.id, "b"),
			engine.answerTelegramQuestion(question.id, "custom answer"),
		]);
		expect(
			[first, second].filter((status) => status === "delivered"),
		).toHaveLength(1);
		expect(
			[first, second].filter((status) => status === "duplicate"),
		).toHaveLength(1);
		expect(await engine.wait(submission)).toMatchObject({
			status: "done",
			answer: "Answer received",
		});
		expect(
			(await engine.questions(conversation)).find((q) => q.id === question.id)
				.state,
		).toBe("answered");
	} finally {
		await engine.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("late answers to a question whose conversation was aborted are rejected", async () => {
	const engine = await openEngine({
		storage: { kind: "memory" },
		models: models([ask()]),
	});
	try {
		const conversation = await engine.start({ model });
		const submission = await engine.submit(conversation, { content: "Ask" });
		await until(async () => (await engine.questions(conversation)).length > 0);
		const question = (await engine.questions(conversation))[0];
		await engine.abort(conversation);
		expect(await engine.answerQuestion(question.id, "a")).toBe("closed");
		expect((await engine.questions(conversation))[0].state).toBe("stale");
		expect(await engine.wait(submission)).toMatchObject({
			status: "unanswered",
		});
	} finally {
		await engine.close();
	}
});

test("answer after deadline on reopen cannot beat the persisted recommendation", async () => {
	let now = 1000;
	const directory = await mkdtemp(
		join(tmpdir(), "missiond-question-deadline-"),
	);
	const path = join(directory, "engine.sqlite");
	const clock = {
		now: () => now,
		setTimer: () => () => {},
	};
	let engine = await openEngine({
		storage: { kind: "sqlite", path },
		models: models([ask(1000)]),
		clock,
	});
	try {
		const conversation = await engine.start({ model });
		await engine.submit(conversation, { content: "Ask" });
		await until(async () => (await engine.questions(conversation)).length > 0);
		const question = (await engine.questions(conversation))[0];
		await engine.close();
		now = question.deadline;
		engine = await openEngine({
			storage: { kind: "sqlite", path },
			models: models([]),
			clock,
		});
		expect(await engine.answerQuestion(question.id, "b")).toBe("closed");
		expect((await engine.questions(conversation))[0]).toMatchObject({
			state: "assumed",
			answer: "a",
		});
	} finally {
		await engine.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("timeout assumptions are included in the mission report", () => {
	expect(
		appendQuestionAssumptions("Mission finished", [
			{
				id: "q-9",
				conversationId: 1,
				taskId: 9,
				question: "Pick",
				options: ["a"],
				recommended: "a",
				deadline: 10,
				state: "assumed",
				answer: "a",
			},
		]),
	).toBe("Mission finished\n\nQuestion assumptions (timeout):\n- q-9: a");
});

test("timeout records and returns the recommended assumption", async () => {
	let now = 1000;
	const timers = new Map();
	const engine = await openEngine({
		storage: { kind: "memory" },
		models: models([ask(1000), fauxAssistantMessage("Proceeding with a")]),
		clock: {
			now: () => now,
			setTimer: (callback, delay) => {
				const key = {};
				timers.set(key, { callback, at: now + delay });
				return () => timers.delete(key);
			},
		},
	});
	try {
		const conversation = await engine.start({ model });
		const submission = await engine.submit(conversation, { content: "Ask" });
		await until(async () => (await engine.questions(conversation)).length > 0);
		const question = (await engine.questions(conversation))[0];
		now = question.deadline;
		for (const [key, timer] of [...timers])
			if (timer.at <= now) {
				timers.delete(key);
				timer.callback();
			}
		expect(await engine.wait(submission)).toMatchObject({
			status: "done",
			answer: "Proceeding with a",
		});
		expect((await engine.questions(conversation))[0]).toMatchObject({
			state: "assumed",
			answer: "a",
		});
	} finally {
		await engine.close();
	}
});
