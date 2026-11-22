import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openEngine } from "../../src/engine/index.ts";

const [path, repo, root] = process.argv.slice(2);
const context = BACKGROUND_CONTEXT;
const LegacyMissions = defineDoc({
	kind: "missiond.mission",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: () => true,
});
const models = createModels();
const faux = fauxProvider();
models.setProvider(faux.provider);
faux.setResponses([fauxAssistantMessage("Legacy record completed")]);
const storage = await openNodeSqliteStorage(path);
const harness = await Harness.open(
	storage,
	{ models, registry: createRegistry() },
	context,
);
const id = "e26e23cf-26f7-45dc-9327-e6db2653a910";
const base = (await import("node:child_process"))
	.execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" })
	.trim();
await harness.commit(async (tx) => {
	(await tx.doc(LegacyMissions)).items.push({
		id,
		requestId: "legacy-request",
		repo,
		prompt: "Finish the existing mission",
		branch: `missiond/${id}`,
		worktree: `${root}/${id}`,
		base,
		model: { provider: "faux", modelId: "faux-1" },
		phase: "queued",
		conversationId: null,
		report: "",
	});
}, context);
await harness.close(context);

const engine = await openEngine({
	models,
	storage: { kind: "sqlite", path },
	missions: { worktreeRoot: root },
});
const input = {
	requestId: "legacy-request",
	repo,
	prompt: "A retry must remain deduped",
	model: { provider: "faux", modelId: "faux-1" },
};
const duplicate = await engine.missions.start(input);
const completed = await engine.missions.wait(id);
process.send({
	id,
	duplicate,
	mission: completed,
	items: await engine.missions.list(),
});
await engine.close();
process.disconnect();
