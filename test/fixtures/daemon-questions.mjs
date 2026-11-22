import assert from "node:assert/strict";
import { connect } from "node:net";
import { openDaemon } from "../../src/daemon/server.ts";

const directory = process.argv[2];
const question = {
	id: "q-12",
	conversationId: 12,
	taskId: 23,
	question: "Choose",
	options: ["a", "b"],
	recommended: "a",
	deadline: 100,
	state: "pending",
};
let questionConversation;
let answerCall;
const daemon = await openDaemon({
	directory,
	open: async () => ({
		missions: {
			list: async () => [{ id: "mission-1", conversationId: 12 }],
			start: async () => "mission-1",
			abort: async () => {},
			followUp: async () => "mission-2",
			wait: async () => {},
		},
		questions: async (id) => {
			questionConversation = id;
			return [question];
		},
		answerQuestion: async (id, answer) => {
			answerCall = [id, answer];
			return "delivered";
		},
		close: async () => {},
	}),
});
async function request(value) {
	const socket = connect(daemon.socketPath);
	let data = "";
	try {
		return await new Promise((resolve, reject) => {
			socket.on("error", reject);
			socket.on("data", (chunk) => {
				data += chunk.toString();
				const newline = data.indexOf("\n");
				if (newline < 0) return;
				resolve(JSON.parse(data.slice(0, newline)));
				socket.end();
			});
			socket.once("connect", () => socket.write(`${JSON.stringify(value)}\n`));
		});
	} finally {
		socket.destroy();
	}
}
try {
	assert.deepEqual(
		await request({ id: "uuid-1", op: "questions", missionId: "mission-1" }),
		{ id: "uuid-1", ok: true, result: [question] },
	);
	assert.equal(questionConversation, 12);
	assert.deepEqual(
		await request({
			id: "uuid-2",
			op: "answer",
			questionId: "q-12",
			answer: "b",
		}),
		{ id: "uuid-2", ok: true, result: "delivered" },
	);
	assert.deepEqual(answerCall, ["q-12", "b"]);
} finally {
	await daemon.close();
}
