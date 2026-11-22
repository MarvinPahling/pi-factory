import { expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../src/engine/index.ts";

const model = { provider: "faux", modelId: "faux-1" };
function setup(responses) {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	return models;
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
	for (let i = 0; i < 1000; i++) {
		if (check()) return;
		await tick();
	}
	throw new Error("condition not reached");
}

test("memory engine starts, watches, deduplicates submissions and closes watches", async () => {
	const engine = await openEngine({
		storage: { kind: "memory" },
		models: setup([fauxAssistantMessage("Paris")]),
	});
	try {
		const id = await engine.start({ model });
		const watch = await engine.watch(id);
		const values = [];
		watch.start((value) => {
			values.push(value);
		});
		const submission = await engine.submit(id, {
			content: "capital?",
			requestId: "one",
		});
		expect(await engine.wait(submission)).toMatchObject({
			status: "done",
			answer: "Paris",
		});
		expect(
			await engine.submit(id, { content: "capital?", requestId: "one" }),
		).toBe(submission);
		await until(() =>
			values.some((value) => JSON.stringify(value).includes("Paris")),
		);
		await engine.close();
		expect(await watch.closed).toBe("ended");
	} finally {
		await engine.close();
	}
});

test("signal delivery and abort operate on parked tools with an injected clock", async () => {
	let now = 123456;
	const timers = new Map();
	const models = setup([
		fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("received"),
		fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
	]);
	let taskId;
	const engine = await openEngine({
		storage: { kind: "memory" },
		models,
		clock: {
			now: () => now,
			setTimer: (callback, delay) => {
				const key = {};
				timers.set(key, { callback, at: now + delay });
				return () => timers.delete(key);
			},
		},
		tools: [
			{
				name: "wait",
				description: "wait",
				parameters: { type: "object", properties: {} },
				replay: "safe",
				execute: async (_args, api) => {
					taskId = api.taskId;
					expect(api.now()).toBe(now);
					const answer = await api.readSignal("answer");
					if (answer && "value" in answer)
						return { text: String(answer.value) };
					return { sleep: { keys: ["answer"], until: now + 1000 } };
				},
			},
		],
	});
	try {
		const id = await engine.start({ model });
		const submission = await engine.submit(id, { content: "wait" });
		await until(() => taskId !== undefined);
		expect(await engine.signal(taskId, "answer", "yes")).toBe("delivered");
		expect(await engine.wait(submission)).toMatchObject({
			status: "done",
			answer: "received",
		});
		taskId = undefined;
		const stopped = await engine.submit(id, { content: "wait again" });
		await until(() => taskId !== undefined);
		await engine.abort(id);
		expect(await engine.wait(stopped)).toMatchObject({
			status: "unanswered",
			reason: "aborted",
		});
		expect(await engine.signal(taskId, "answer", "late")).toBe("closed");
		now += 2000;
		for (const timer of [...timers.values()])
			if (timer.at <= now) timer.callback();
	} finally {
		await engine.close();
	}
});

test("fake clock wakes a parked tool at its durable deadline", async () => {
	let now = 5000;
	const timers = new Map();
	let expired = false;
	const engine = await openEngine({
		storage: { kind: "memory" },
		models: setup([
			fauxAssistantMessage(fauxToolCall("deadline", {}), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("expired"),
		]),
		clock: {
			now: () => now,
			setTimer: (callback, delay) => {
				const key = {};
				timers.set(key, { callback, at: now + delay });
				return () => timers.delete(key);
			},
		},
		tools: [
			{
				name: "deadline",
				description: "deadline",
				parameters: { type: "object", properties: {} },
				replay: "safe",
				execute: async (_args, api) => {
					const state = await api.readSignal("deadline");
					if (state && "expired" in state) {
						expired = true;
						return { text: "deadline reached" };
					}
					return { sleep: { keys: ["deadline"], until: 6000 } };
				},
			},
		],
	});
	try {
		const id = await engine.start({ model });
		const submission = await engine.submit(id, {
			content: "wait until deadline",
		});
		await until(() => [...timers.values()].some((timer) => timer.at === 6000));
		expect(expired).toBe(false);
		now = 6000;
		for (const [key, timer] of [...timers])
			if (timer.at <= now) {
				timers.delete(key);
				timer.callback();
			}
		expect(await engine.wait(submission)).toEqual({
			status: "done",
			answer: "expired",
		});
		expect(expired).toBe(true);
	} finally {
		await engine.close();
	}
});
