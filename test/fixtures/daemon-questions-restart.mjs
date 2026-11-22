import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openDaemon } from "../../src/daemon/server.ts";
import { openEngine } from "../../src/engine/index.ts";

const [directory, mode] = process.argv.slice(2);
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
		: [fauxAssistantMessage("Recovered after the answer")],
);
// A deterministic clock keeps the question deadline identical across processes;
// timers still use Node so the durable scheduler can wake normally.
const clock = {
	now: () => 1_700_000_000_000,
	setTimer(callback, delayMs) {
		const timer = setTimeout(callback, delayMs);
		return () => clearTimeout(timer);
	},
};
let engine;
const daemon = await openDaemon({
	directory,
	acknowledgeUncleanShutdown: mode === "reopen",
	open: async (path, beforeRun) => {
		engine = await openEngine({
			models,
			storage: { kind: "sqlite", path },
			clock,
			missions: {
				beforeRun,
				worktreeRoot: `${directory}/worktrees`,
				roleModels: Object.fromEntries(
					["orchestrator", "planner", "worker", "reviewer"].map((role) => [
						role,
						{ provider: "faux", modelId: "faux-1" },
					]),
				),
			},
		});
		return engine;
	},
});
process.send({ type: "ready", socketPath: daemon.socketPath });
for (let i = 0; i < 1000; i++) {
	const mission = (await engine.missions.list())[0];
	if (
		mission?.conversationId !== null &&
		mission?.conversationId !== undefined
	) {
		const [question] = await engine.questions(mission.conversationId);
		const sleeping = (await engine.inspectTasks()).some(
			(task) => task.id === question?.taskId && task.status === "sleeping",
		);
		if (question && sleeping) {
			process.send({ type: "parked", question, missionId: mission.id });
			break;
		}
	}
	await new Promise((resolve) => setTimeout(resolve, 10));
}
process.on("SIGTERM", async () => {
	await daemon.close();
	process.disconnect();
});
