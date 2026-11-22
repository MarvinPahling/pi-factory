import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { openDaemon } from "../../src/daemon/server.ts";
import { openEngine } from "../../src/engine/index.ts";

const [directory, mode] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses(
	mode === "first" || mode === "client-first" || mode === "abort-crash"
		? [
				async (_context, options) => {
					process.send({ type: "busy" });
					await new Promise((resolve) => {
						if (options.signal?.aborted) resolve();
						else
							options.signal?.addEventListener("abort", resolve, {
								once: true,
							});
					});
					if (mode === "abort-crash") {
						process.send({ type: "aborting" });
						await new Promise(() => {});
					}
					return fauxAssistantMessage("aborted", { stopReason: "aborted" });
				},
			]
		: [
				fauxAssistantMessage("Recovered mission"),
				...Array.from({ length: 10 }, () =>
					fauxAssistantMessage("Follow-up done"),
				),
			],
);
if (mode === "idle-wait")
	faux.setResponses([
		async () => {
			process.send({ type: "busy" });
			await new Promise((resolve) => process.once("message", resolve));
			return fauxAssistantMessage("Initial answer");
		},
		async () => {
			process.send({ type: "steer-running" });
			await new Promise(() => {});
		},
	]);
try {
	const daemon = await openDaemon({
		directory,
		// No shell commands in these fixtures: simulate explicit operator inspection.
		acknowledgeUncleanShutdown: mode === "reopen" || mode === "client-reopen",
		open: (path) =>
			openEngine({
				models,
				storage: { kind: "sqlite", path },
				missions: {
					worktreeRoot: `${directory}/worktrees`,
					...(mode.startsWith("client-")
						? {
								roleModels: Object.fromEntries(
									["orchestrator", "planner", "worker", "reviewer"].map(
										(role) => [role, { provider: "faux", modelId: "faux-1" }],
									),
								),
							}
						: {}),
				},
			}),
	});
	process.send({ type: "ready" });
	process.on("SIGTERM", async () => {
		await daemon.close();
		process.disconnect();
	});
} catch {
	process.exit(1);
}
