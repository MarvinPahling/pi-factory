import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../../src/engine/index.ts";

const [mode, path, conversationId, submissionId] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses(
	mode === "first"
		? [
				fauxAssistantMessage(fauxToolCall("recover", {}), {
					stopReason: "toolUse",
				}),
			]
		: [fauxAssistantMessage("Recovered answer")],
);
const engine = await openEngine({
	models,
	storage: { kind: "sqlite", path },
	tools: [
		{
			name: "recover",
			description: "Replay-safe recovery probe",
			parameters: { type: "object", properties: {} },
			replay: "safe",
			execute: async (_args, api) => {
				const token = await api.memo("token", crypto.randomUUID());
				process.send({ type: "tool", token, taskId: api.taskId });
				if (mode === "first")
					await new Promise((_resolve, reject) => {
						const timer = setInterval(() => {}, 1000);
						api.signal.addEventListener(
							"abort",
							() => {
								clearInterval(timer);
								reject(api.signal.reason);
							},
							{ once: true },
						);
					});
				return { text: "Tool recovered" };
			},
		},
	],
});
if (mode === "first") {
	const id = await engine.start({
		model: { provider: "faux", modelId: "faux-1" },
	});
	const submission = await engine.submit(id, {
		content: "recover",
		requestId: "crash-test",
	});
	process.send({
		type: "admitted",
		conversationId: id,
		submissionId: submission,
	});
} else {
	const duplicate = await engine.submit(Number(conversationId), {
		content: "recover",
		requestId: "crash-test",
	});
	const result = await engine.wait(Number(submissionId));
	const watch = await engine.watch(Number(conversationId));
	process.send({ type: "answer", result, duplicate, value: watch.value });
	await watch.stop();
	await engine.close();
	process.disconnect();
}
