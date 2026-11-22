import type { Models } from "@earendil-works/pi-ai/models";
import {
	AssistantEntry,
	type ConversationId,
	configure,
	defineDoc,
	defineExtension,
	defineTool,
	SubmissionSettled,
	type TaskId,
} from "@earendil-works/pi-durable";
import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { createAskUserTool } from "./questions.ts";

export type Role = "orchestrator" | "planner" | "worker" | "reviewer";
export type RoleModel = { provider: string; modelId: string };
export type RoleModels = Record<Role, RoleModel>;
/** The only role routing seam. Explicit intake models override every role. */
export async function selectRoleModels(
	models: Models,
	overrides?: Partial<RoleModels>,
	all?: RoleModel,
): Promise<RoleModels> {
	const sol = { provider: "openai-codex", modelId: "gpt-6.1-sol" };
	const anthropic =
		models.getModel("anthropic", "claude-opus-5-5") &&
		(await models.getAuth("anthropic").catch(() => undefined));
	const selected: RoleModels = {
		orchestrator: sol,
		planner: sol,
		worker: { provider: "openai-codex", modelId: "gpt-6-luna" },
		reviewer: anthropic
			? { provider: "anthropic", modelId: "claude-opus-5-5" }
			: sol,
		...overrides,
	};
	for (const role of Object.keys(selected) as Role[]) {
		if (all) selected[role] = all;
		const m = selected[role];
		if (!models.getModel(m.provider, m.modelId))
			throw new Error(
				`Unavailable model ${m.provider}/${m.modelId}; configure an installed provider and catalog model ID.`,
			);
		if (!(await models.getAuth(m.provider).catch(() => undefined)))
			throw new Error(
				`Authentication unavailable for ${m.provider}; sign in with Pi or configure provider credentials.`,
			);
	}
	return selected;
}

/** Bootstrap quota eligibility is supplied by the host; omission means unknown/assumed available. */
export async function selectReviewerModel(
	models: Models,
	available?: () => Promise<boolean>,
): Promise<RoleModel> {
	const eligible =
		models.getModel("anthropic", "claude-opus-5-5") &&
		(await models.getAuth("anthropic").catch(() => undefined));
	const model =
		eligible && (!available || (await available()))
			? { provider: "anthropic", modelId: "claude-opus-5-5" }
			: { provider: "openai-codex", modelId: "gpt-6.1-sol" };
	if (!models.getModel(model.provider, model.modelId))
		throw new Error(`Unavailable model ${model.provider}/${model.modelId}`);
	if (!(await models.getAuth(model.provider).catch(() => undefined)))
		throw new Error(`Authentication unavailable for ${model.provider}`);
	return model;
}
export const RolesDoc = defineDoc<{
	models: RoleModels | null;
	active: number | null;
	children: number[];
	instructions: string;
	automaticReviewer: boolean;
}>({
	kind: "missiond.roles",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({
		models: null,
		active: null,
		children: [],
		instructions: "",
		automaticReviewer: false,
	}),
	checkpointWhen: () => true,
});
const text = (value: string) => ({
	output: [{ type: "text" as const, text: value }],
});
export function createRoleTools(reviewerAvailable?: () => Promise<boolean>) {
	return defineExtension({
		name: "missiond.roles",
		tools: [
			defineTool({
				name: "delegate_roles",
				description:
					"Run planner, worker or reviewer on fresh self-contained briefs. Only inspection workers may run in parallel; implementation uses a single brief. Await results before delegating again.",
				parameters: {
					type: "object",
					properties: {
						role: { type: "string", enum: ["planner", "worker", "reviewer"] },
						readOnly: { type: "boolean" },
						briefs: {
							type: "array",
							items: { type: "string" },
							minItems: 1,
							maxItems: 8,
						},
					},
					required: ["role", "readOnly", "briefs"],
					additionalProperties: false,
				},
				replay: "safe",
				execute: async (raw, api, ctx) => {
					const args = raw as {
						role: "planner" | "worker" | "reviewer";
						readOnly: boolean;
						briefs: string[];
					};
					const readOnly = args.role !== "worker" || args.readOnly;
					if (!readOnly && args.briefs.length !== 1)
						return {
							...text(
								"Implementation workers must run serially with one brief.",
							),
							isError: true,
						};
					const acquired = await api.commit(async (tx) => {
						const d = await tx.doc(RolesDoc, api.conversationId);
						if (d.active && d.active !== api.taskId) {
							const task = await tx.task(d.active as TaskId);
							if (task && task.state.status !== "terminal") return false;
						}
						d.active = api.taskId;
						return true;
					}, ctx);
					if (!acquired)
						return {
							...text(
								"Another delegation batch is active; await it before retrying.",
							),
							isError: true,
						};
					const agent = await api.agent(ctx);
					const reviewChoice = await api.commit(async (tx) => {
						const d = await tx.doc(RolesDoc, api.conversationId);
						const existing =
							(await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items
								.length > 0;
						return args.role === "reviewer" && d.automaticReviewer && !existing;
					}, ctx);
					const reviewer = reviewChoice
						? await selectReviewerModel(api.models, reviewerAvailable)
						: undefined;
					const children = await api.commit(async (tx) => {
						const existing = (
							await tx.scanConversations({ ownerTaskId: api.taskId }, 8)
						).items;
						if (existing.length)
							return existing.map((c) => c.id).sort((a, b) => a - b);
						const d = await tx.doc(RolesDoc, api.conversationId);
						const ids: ConversationId[] = [];
						for (let i = 0; i < args.briefs.length; i++) {
							const child = await tx.createConversation({
								ownership: { kind: "task", taskId: api.taskId },
							});
							await configure(tx, child.id, {
								model: reviewer ?? d.models?.[args.role] ?? agent.model,
								cwd: agent.cwd,
								thinkingLevel: args.role === "worker" ? "max" : "high",
								tools: readOnly
									? [createReadTool(), createAskUserTool()]
									: [
											createReadTool(),
											createWriteTool(),
											createEditTool(),
											createBashTool(),
											createAskUserTool(),
										],
								instructions: `${d.instructions || agent.instructions || ""}\nYou are the ${args.role}. ${readOnly ? "Inspect only; do not mutate files." : "Implement and test the brief in this worktree."} Return concrete findings, checks and risks. Your task is the fresh input brief, not the orchestrator history.`,
								compaction: { enabled: true, backgroundTokens: 32768 },
							});
							ids.push(child.id);
							d.children.push(child.id);
						}
						return ids;
					}, ctx);
					await api.details({ conversationIds: children }, ctx);
					const pending = [];
					const answers = [];
					for (let i = 0; i < children.length; i++) {
						const key = `child:${i}`;
						const state = await api.readSignal(SubmissionSettled, key, ctx);
						if (state && "value" in state) {
							const result = state.value;
							if (result.status === "done" && result.type === "input") {
								const entry = await api.commit(
									(tx) => tx.entry(AssistantEntry, result.answer),
									ctx,
								);
								answers.push({
									conversationId: children[i],
									result: entry?.model,
								});
							} else answers.push({ conversationId: children[i], result });
						} else {
							const child = await api.conversation(children[i], ctx);
							if (!child) throw new Error("Owned role conversation missing");
							await child.submit(
								{
									type: "input",
									content: args.briefs[i],
									requestId: `role:${api.taskId}:${i}`,
									notify: { taskId: api.taskId, key },
								},
								ctx,
							);
							pending.push(SubmissionSettled.key(key));
						}
					}
					if (pending.length) return { sleep: { signals: pending } };
					await api.commit(async (tx) => {
						const d = await tx.doc(RolesDoc, api.conversationId);
						if (d.active === api.taskId) d.active = null;
					}, ctx);
					return text(JSON.stringify(answers));
				},
			}),
			defineTool({
				name: "search_history",
				description:
					"Search full retained mission and child transcripts, including pre-compaction history. Literal case-insensitive query.",
				parameters: {
					type: "object",
					properties: { query: { type: "string", minLength: 1 } },
					required: ["query"],
				},
				replay: "safe",
				execute: async (raw, api, ctx) => {
					const { query } = raw as { query: string };
					const ids = await api.commit(
						async (tx) => [
							api.conversationId,
							...((await tx.doc(RolesDoc, api.conversationId))
								.children as ConversationId[]),
						],
						ctx,
					);
					const matches = [];
					for (const id of ids) {
						let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
						do {
							const page = await api.commit(
								(tx) => tx.scanEntries({ conversationId: id }, 100, cursor),
								ctx,
							);
							for (const entry of page.items)
								if (
									JSON.stringify(entry)
										.toLowerCase()
										.includes(query.toLowerCase())
								)
									matches.push({ conversationId: id, entry });
							cursor = page.next;
						} while (cursor);
					}
					return text(JSON.stringify(matches).slice(0, 24000));
				},
			}),
		],
	});
}
export const RoleTools = createRoleTools();
