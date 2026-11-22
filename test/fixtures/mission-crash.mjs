import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../../src/engine/index.ts";

const [mode, path, repo, root] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses(
	mode === "first"
		? [
				fauxAssistantMessage(
					fauxToolCall("delegate_roles", {
						role: "worker",
						readOnly: false,
						briefs: ["Write result.txt"],
					}),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(
					fauxToolCall("write", {
						path: "result.txt",
						content: "crash durable\n",
					}),
					{ stopReason: "toolUse" },
				),
				async () => {
					const mission = (await engine.missions.list())[0];
					const steering = await engine.submit(mission.conversationId, {
						content: "Keep the recovered report",
						requestId: "durable-steer",
						whenBusy: "steer",
						whenIdle: "reject",
					});
					process.send({ type: "interrupted", steering });
					await new Promise(() => {});
				},
			]
		: [
				fauxAssistantMessage("Recovered worker"),
				fauxAssistantMessage("Recovered mission report"),
			],
);
const engine = await openEngine({
	models,
	storage: { kind: "sqlite", path },
	missions: { worktreeRoot: root },
});
const input = {
	requestId: "crash-mission",
	repo,
	prompt: "Write result.txt",
	model: { provider: "faux", modelId: "faux-1" },
};
const id = await engine.missions.start(input);
const duplicate = await engine.missions.start(input);
process.send({ type: "admitted", id, duplicate });
if (mode !== "first") {
	const mission = await engine.missions.wait(id);
	const steering = await engine.submit(mission.conversationId, {
		content: "Retry must not start more work",
		requestId: "durable-steer",
		whenBusy: "steer",
		whenIdle: "reject",
	});
	let newSteeringRejected = false;
	try {
		await engine.submit(mission.conversationId, {
			content: "New terminal steering",
			requestId: "new-steer",
		});
	} catch (error) {
		newSteeringRejected =
			error.message === "Mission is no longer accepting steering";
	}
	process.send({
		steering,
		newSteeringRejected,
		type: "report",
		mission,
		items: await engine.missions.list(),
	});
	await engine.close();
	process.disconnect();
}
