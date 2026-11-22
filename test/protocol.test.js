import { expect, test } from "bun:test";
import { parseRequest } from "../src/protocol/index.ts";

test("protocol validates every operation and rejects extra, unbounded and invalid fields", () => {
	for (const value of [
		null,
		[],
		{},
		{ id: "1", op: "unknown" },
		{ id: "1", op: "list", extra: true },
		{ id: "1", op: "status", missionId: 1 },
		{ id: "1", op: "start", requestId: "a", repo: "/tmp", prompt: " " },
		{
			id: "1",
			op: "steer",
			missionId: "a",
			requestId: "b",
			content: "x".repeat(32769),
		},
		{
			id: "1",
			op: "start",
			requestId: "a",
			repo: "/tmp",
			prompt: "a",
			model: { provider: "a", modelId: "b", secret: "bad" },
		},
		{ id: "1", op: "answer", questionId: "q-1", answer: "a".repeat(4097) },
	])
		expect(() => parseRequest(value)).toThrow();
	for (const op of ["list", "unwatch"])
		expect(parseRequest({ id: "1", op }).op).toBe(op);
	for (const op of ["status", "watch", "questions"])
		expect(parseRequest({ id: "1", op, missionId: "mission" }).op).toBe(op);
	expect(
		parseRequest({ id: "a", op: "abort", missionId: "m", requestId: "abort" })
			.op,
	).toBe("abort");
	for (const op of ["steer", "followUp"])
		expect(
			parseRequest({
				id: "1",
				op,
				missionId: "mission",
				requestId: "request",
				content: "hello",
			}).op,
		).toBe(op);
	expect(
		parseRequest({ id: "1", op: "answer", questionId: "q-1", answer: "yes" })
			.op,
	).toBe("answer");
});
