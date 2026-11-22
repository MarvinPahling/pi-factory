export { selectRoleModels } from "./roles.ts";

import {
	answerQuestion,
	createAskUserTool,
	listQuestions,
	type Question,
} from "./questions.ts";
import { createRoleTools, RolesDoc } from "./roles.ts";
import { telegramState } from "./telegram-state.ts";

export type {
	Mission,
	MissionOptions,
	MissionStart,
	Missions,
} from "./missions.ts";
export { MissionInputError } from "./missions.ts";
export { createMissionModels, piCredentialStore } from "./models.ts";

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import type {
	ConversationId,
	SignalToken,
	SubmissionId,
	TaskId,
} from "@earendil-works/pi-durable";
import {
	AssistantEntry,
	createRegistry,
	defineExtension,
	defineSignal,
	defineTool,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
	type MissionOptions,
	type Missions,
	openMissions,
} from "./missions.ts";

type JsonObject = { [key: string]: JsonValue };

export interface EngineClock {
	now(): number;
	setTimer(
		callback: () => void,
		delayMs: number,
		options: { readonly background: boolean },
	): (() => void) | undefined;
}
export interface EngineToolApi {
	readonly taskId: number;
	readonly signal: AbortSignal | undefined;
	now(): number;
	readSignal(
		key: string,
	): Promise<{ value: JsonValue } | { expired: true } | undefined>;
	memo(key: string, value: JsonValue): Promise<JsonValue>;
}
export interface EngineTool {
	name: string;
	description: string;
	parameters: JsonObject;
	replay?: "safe";
	execute(
		args: unknown,
		api: EngineToolApi,
	): Promise<{ text: string } | { sleep: { keys?: string[]; until?: number } }>;
}
export interface EngineOptions {
	models: Models;
	missions?: MissionOptions;
	storage?: { kind: "sqlite"; path?: string } | { kind: "memory" };
	clock?: EngineClock;
	tools?: EngineTool[];
}
export interface EngineView {
	entries: JsonObject[];
	docs: JsonObject;
}
export interface EngineWatch {
	readonly value: EngineView;
	start(
		listener: (value: EngineView, ops: JsonValue[]) => void | Promise<void>,
	): void;
	stop(): Promise<void>;
	readonly closed: Promise<string>;
}
export interface EngineResult {
	status: "done" | "unanswered";
	answer?: string;
	reason?: string;
}
export interface Engine {
	readonly missions: Missions;
	questions(conversationId: number): Promise<Question[]>;
	answerQuestion(
		questionId: string,
		answer: string,
	): Promise<"delivered" | "duplicate" | "invalid" | "closed" | "not_found">;
	answerTelegramQuestion(
		questionId: string,
		answer: string,
	): Promise<"delivered" | "duplicate" | "invalid" | "closed" | "not_found">;
	telegram: {
		offset(): Promise<number>;
		setOffset(offset: number): Promise<void>;
		reserveSend(key: string): Promise<boolean>;
		freeTextQuestion(): Promise<string | undefined>;
		bindFreeTextQuestion(id?: string): Promise<void>;
	};
	start(options: {
		model: { provider: string; modelId: string };
	}): Promise<number>;
	submit(
		conversationId: number,
		input: {
			content: string;
			requestId?: string;
			whenBusy?: "steer" | "followUp" | "reject";
			whenIdle?: "reject";
		},
	): Promise<number>;
	wait(submissionId: number): Promise<EngineResult>;
	watch(conversationId: number): Promise<EngineWatch>;
	signal(
		taskId: number,
		key: string,
		value: JsonValue,
	): Promise<"delivered" | "duplicate" | "invalid" | "closed" | "not_found">;
	abort(conversationId: number): Promise<void>;
	/** Point-in-time committed durable task states for diagnostics and tests. */
	inspectTasks(): Promise<Array<{ id: number; kind: string; status: string }>>;
	close(): Promise<void>;
}

const context = BACKGROUND_CONTEXT;
const inputSignal = defineSignal({
	name: "missiond.input",
	version: 1,
	schema: {},
}) as SignalToken<JsonValue>;
function checkedId(value: number) {
	if (!Number.isSafeInteger(value) || value <= 0)
		throw new RangeError("Expected a positive integer ID");
	return value;
}

/** One engine owns one storage file. Callers must serialize ownership across processes. */
export async function openEngine(options: EngineOptions): Promise<Engine> {
	const registry = createRegistry();
	registry.install(CodingTools);
	const askUserTool = createAskUserTool();
	registry.install(createRoleTools(options.missions?.reviewerAvailable));
	registry.install(
		defineExtension({ name: "missiond.questions", tools: [askUserTool] }),
	);
	registry.install(
		defineExtension({
			name: "missiond.tools",
			tools: (options.tools ?? []).map((tool) =>
				defineTool({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
					replay: tool.replay,
					execute: async (args, api, toolContext) => {
						const result = await tool.execute(args, {
							taskId: api.taskId,
							signal: toolContext.abortSignal,
							now: () => api.now(),
							readSignal: (key) =>
								api.readSignal(inputSignal, key, toolContext),
							memo: (key, value) => api.memo(key, value, toolContext),
						});
						return "text" in result
							? { output: [{ type: "text" as const, text: result.text }] }
							: {
									sleep: {
										until: result.sleep.until,
										signals: result.sleep.keys?.map((key) =>
											inputSignal.key(key),
										),
									},
								};
					},
				}),
			),
		}),
	);
	const storage = await (async () => {
		if (options.storage?.kind === "memory") return new MemoryStorage();
		const path =
			options.storage?.path ?? join(homedir(), ".missiond", "engine.sqlite");
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		const { openNodeSqliteStorage } = await import(
			"@earendil-works/pi-durable/storage/sqlite/node"
		);
		return openNodeSqliteStorage(path);
	})();
	const clock = options.clock;
	const harness = await Harness.open(
		storage,
		{
			models: options.models,
			settings: {
				afterFailedRun: "withdraw",
				compaction: { enabled: true, backgroundTokens: 32768 },
			},
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
			registry,
			now: clock ? () => clock.now() : undefined,
			setTimer: clock
				? (callback, delay, timerOptions) =>
						clock.setTimer(callback, delay, timerOptions)
				: undefined,
		},
		context,
	);
	const conversation = async (id: number) => {
		const found = await harness.conversation(
			checkedId(id) as ConversationId,
			context,
		);
		if (!found) throw new Error(`Unknown conversation: ${id}`);
		return found;
	};
	const durableTelegram = telegramState(harness);
	const missions = await openMissions(
		harness,
		options.models,
		options.missions ?? {},
	);
	harness.resume();
	return {
		missions: missions.api,
		questions: async (id) => {
			const root = await harness.snapshot(
				RolesDoc,
				checkedId(id) as ConversationId,
				context,
			);
			return listQuestions(harness, [id, ...(root?.children ?? [])]);
		},
		answerQuestion: (id, answer) =>
			answerQuestion(
				harness,
				id,
				answer,
				false,
				clock ? () => clock.now() : Date.now,
			),
		answerTelegramQuestion: (id, answer) =>
			answerQuestion(
				harness,
				id,
				answer,
				true,
				clock ? () => clock.now() : Date.now,
			),
		telegram: durableTelegram,
		start: async ({ model }) =>
			(
				await harness.createConversation(
					{ ownership: { kind: "ownerless" }, agent: { model } },
					context,
				)
			).id,
		submit: async (id, input) =>
			missions.submit(checkedId(id) as ConversationId, input),
		wait: async (id) => {
			const submission = await harness.submission(
				checkedId(id) as SubmissionId,
				context,
			);
			if (!submission) throw new Error(`Unknown submission: ${id}`);
			const result = await submission.wait(context);
			if (result.status !== "done")
				return { status: "unanswered", reason: result.reason };
			if (result.type !== "input") return { status: "done" };
			const entry = await harness.commit(
				(tx) => tx.entry(AssistantEntry, result.answer),
				context,
			);
			const message = entry?.model?.[0];
			return {
				status: "done",
				answer:
					message?.role === "assistant"
						? message.content
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join("")
						: "",
			};
		},
		watch: async (id) => {
			const watch = await (await conversation(id)).watch(context);
			// Clone committed values: clients cannot mutate the harness's in-memory documents.
			const view = (value: unknown): EngineView =>
				JSON.parse(JSON.stringify(value));
			return {
				get value() {
					return view(watch.value);
				},
				start: (listener) =>
					watch.start(async (call) => {
						if (call.kind === "value")
							await listener(
								view(call.value),
								JSON.parse(JSON.stringify(call.ops)),
							);
					}),
				stop: async () => {
					await watch.stop();
				},
				closed: watch.closed.then((end) => end.kind),
			};
		},
		signal: (id, key, value) =>
			harness.signal(checkedId(id) as TaskId, inputSignal, key, value, context),
		abort: async (id) => (await conversation(id)).abort(context),
		inspectTasks: async () => {
			const inspected = await harness.inspect(context);
			return inspected.tasks.map((task) => ({
				id: task.record.id,
				kind: task.record.kind,
				status: task.state.kind,
			}));
		},
		close: async () => {
			missions.stop();
			await harness.close(context);
			await missions.settled();
		},
	};
}
