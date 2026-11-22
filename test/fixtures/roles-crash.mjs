import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
	createRoleTools,
	RolesDoc,
	RoleTools,
} from "../../src/engine/roles.ts";

const [mode, path, topology] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
registry.install(CodingTools);
registry.install(
	createRoleTools(async () => {
		process.send({ type: "eligibility" });
		if (mode !== "first")
			throw new Error("Reviewer decision must survive restart");
		return true;
	}),
);
const reviewer = fauxProvider({
	provider: "anthropic",
	models: [{ id: "claude-opus-5-5" }],
});
models.setProvider(reviewer.provider);
let h;
const block = async (context) => {
	process.send({ type: "child", context });
	await new Promise(() => {});
};
faux.setResponses(
	mode === "first"
		? [
				fauxAssistantMessage(
					fauxToolCall("delegate_roles", {
						role: topology === "reviewer" ? "reviewer" : "worker",
						readOnly: true,
						briefs:
							topology === "reviewer"
								? ["Review A"]
								: ["Inspect A", "Inspect B"],
					}),
					{ stopReason: "toolUse" },
				),
				block,
				block,
			]
		: [
				fauxAssistantMessage("Inspection recovered"),
				fauxAssistantMessage("Inspection recovered"),
				fauxAssistantMessage("Mission recovered"),
			],
);
if (topology === "reviewer") {
	reviewer.setResponses(
		mode === "first" ? [block] : [fauxAssistantMessage("Review recovered")],
	);
	if (mode !== "first")
		faux.setResponses([fauxAssistantMessage("Mission recovered")]);
}
h = await Harness.open(
	await openNodeSqliteStorage(path),
	{ models, registry },
	ctx,
);
const root = await h.root(ctx, {
	agent: {
		model: { provider: "faux", modelId: "faux-1" },
		tools: RoleTools.tools,
	},
});
if (topology === "reviewer" && mode === "first")
	await h.commit(async (tx) => {
		(await tx.doc(RolesDoc, root.id)).automaticReviewer = true;
	}, ctx);
const s = await root.submit(
	{ type: "input", content: "Inspect", requestId: "roles" },
	ctx,
);
process.on("message", async (message) => {
	if (message === "inspect")
		process.send({
			type: "state",
			state: await h.commit(
				async (tx) =>
					JSON.parse(JSON.stringify(await tx.doc(RolesDoc, root.id))),
				ctx,
			),
		});
});
if (mode !== "first") {
	const result = await s.wait(ctx);
	process.send({
		type: "done",
		result,
		state: await h.commit(
			async (tx) => JSON.parse(JSON.stringify(await tx.doc(RolesDoc, root.id))),
			ctx,
		),
		conversations: (await h.commit((tx) => tx.scanConversations({}, 100), ctx))
			.items,
	});
	await h.close(ctx);
	process.disconnect();
} else h.resume();
