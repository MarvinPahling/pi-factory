import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../../src/engine/index.ts";

const [mode, path, conversationId, submissionId, questionId] =
	process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses(
	mode === "first"
		? [
				fauxAssistantMessage(
					fauxToolCall("ask_user", {
						question: "Choose",
						options: ["a", "b"],
						recommended: "a",
						timeoutMs: 60000,
					}),
					{ stopReason: "toolUse" },
				),
			]
		: [fauxAssistantMessage("Question answered")],
);
const engine = await openEngine({ models, storage: { kind: "sqlite", path } });
if (mode === "first") {
	const id = await engine.start({
		model: { provider: "faux", modelId: "faux-1" },
	});
	const submission = await engine.submit(id, {
		content: "Ask",
		requestId: "question-crash",
	});
	for (let i = 0; i < 500; i++) {
		const [question] = await engine.questions(id);
		const sleeping = (await engine.inspectTasks()).some(
			(task) => task.id === question?.taskId && task.status === "sleeping",
		);
		if (question && sleeping) {
			process.send({
				type: "parked",
				conversationId: id,
				submissionId: submission,
				question,
			});
			break;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
} else {
	const first = await engine.answerQuestion(questionId, "b");
	const retry = await engine.answerQuestion(questionId, "a");
	const result = await engine.wait(Number(submissionId));
	const [question] = await engine.questions(Number(conversationId));
	process.send({ type: "answer", first, retry, result, question });
	await engine.close();
	process.disconnect();
}
