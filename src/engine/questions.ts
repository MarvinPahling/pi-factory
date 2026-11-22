import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import {
	defineDoc,
	defineSignal,
	defineTool,
} from "@earendil-works/pi-durable";

export type Question = {
	id: string;
	conversationId: number;
	taskId: number;
	question: string;
	options: string[];
	recommended: string;
	deadline: number;
	state: "pending" | "answered" | "assumed" | "stale";
	answer?: string;
};
const QuestionsDoc = defineDoc<{ items: Question[] }>({
	kind: "missiond.questions",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: () => true,
});
const Answer = defineSignal({
	name: "missiond.question-answer",
	version: 1,
	schema: {
		type: "object",
		properties: { answer: { type: "string" } },
		required: ["answer"],
		additionalProperties: false,
	},
});
const context = BACKGROUND_CONTEXT;
const signalKey = (id: string) => `question:${id}`;

export function createAskUserTool() {
	return defineTool({
		name: "ask_user",
		description:
			"Ask the user a question and park until their answer or the deadline. Provide a recommended option that will be assumed on timeout.",
		parameters: {
			type: "object",
			properties: {
				question: { type: "string", minLength: 1, maxLength: 4000 },
				options: {
					type: "array",
					items: { type: "string", minLength: 1, maxLength: 256 },
					maxItems: 12,
				},
				recommended: { type: "string", minLength: 1, maxLength: 256 },
				timeoutMs: { type: "integer", minimum: 1000, maximum: 604800000 },
			},
			required: ["question", "options", "recommended", "timeoutMs"],
			additionalProperties: false,
		},
		replay: "safe",
		execute: async (raw, api, ctx) => {
			const args = raw as {
				question: string;
				options: string[];
				recommended: string;
				timeoutMs: number;
			};
			const id = `q-${api.taskId}`;
			if (!args.options.includes(args.recommended))
				return {
					output: [
						{
							type: "text",
							text: "Recommended answer must be one of the options.",
						},
					],
					isError: true,
				};
			const deadline = await api.commit(async (tx) => {
				const doc = await tx.doc(QuestionsDoc);
				const existing = doc.items.find((item) => item.id === id);
				if (existing) return existing.deadline;
				const at = api.now() + args.timeoutMs;
				doc.items.push({
					id,
					conversationId: api.conversationId,
					taskId: api.taskId,
					question: args.question,
					options: args.options,
					recommended: args.recommended,
					deadline: at,
					state: "pending",
				});
				return at;
			}, ctx);
			const result = await api.readSignal(Answer, signalKey(id), ctx);
			if (result && "value" in result) {
				const answer = (result.value as { answer: string }).answer;
				await api.commit(async (tx) => {
					const item = (await tx.doc(QuestionsDoc)).items.find(
						(q) => q.id === id,
					);
					if (item) {
						item.state = "answered";
						item.answer = answer;
					}
				}, ctx);
				return { output: [{ type: "text", text: `User answered: ${answer}` }] };
			}
			if (result && "expired" in result) {
				await api.commit(async (tx) => {
					const item = (await tx.doc(QuestionsDoc)).items.find(
						(q) => q.id === id,
					);
					if (item) {
						item.state = "assumed";
						item.answer = item.recommended;
					}
				}, ctx);
				return {
					output: [
						{
							type: "text",
							text: `No answer before deadline; assuming recommended option: ${args.recommended}`,
						},
					],
				};
			}
			return {
				sleep: { signals: [Answer.key(signalKey(id))], until: deadline },
			};
		},
	});
}

export function appendQuestionAssumptions(
	report: string,
	questions: Question[],
): string {
	const assumptions = questions
		.filter((question) => question.state === "assumed")
		.map(
			(question) =>
				`- ${question.id}: ${question.answer ?? question.recommended}`,
		);
	return assumptions.length
		? `${report}\n\nQuestion assumptions (timeout):\n${assumptions.join("\n")}`
		: report;
}

export async function listQuestions(
	harness: Harness,
	conversationIds: number[],
): Promise<Question[]> {
	const ids = new Set(conversationIds);
	const items =
		(await harness.snapshot(QuestionsDoc, context))?.items.filter((item) =>
			ids.has(item.conversationId),
		) ?? [];
	const stale = [] as string[];
	for (const item of items) {
		if (item.state !== "pending") continue;
		const task = await harness.getTask(item.taskId as TaskId, context);
		if (
			!task ||
			task.state.status === "terminal" ||
			task.state.status === "completing"
		)
			stale.push(item.id);
	}
	if (stale.length)
		await harness.commit(async (tx) => {
			const doc = await tx.doc(QuestionsDoc);
			for (const item of doc.items)
				if (stale.includes(item.id) && item.state === "pending")
					item.state = "stale";
		}, context);
	return items.map((item) =>
		stale.includes(item.id) ? { ...item, state: "stale" } : item,
	);
}

export async function answerQuestion(
	harness: Harness,
	id: string,
	answer: string,
	allowFreeText = false,
	now: () => number = Date.now,
) {
	const question = (await harness.snapshot(QuestionsDoc, context))?.items.find(
		(item) => item.id === id,
	);
	if (!question) return "not_found" as const;
	if (question.state === "answered") return "duplicate" as const;
	if (question.state !== "pending") return "closed" as const;
	if (!allowFreeText && !question.options.includes(answer))
		return "invalid" as const;
	// Resolve the deadline against the durable question in the same transaction as
	// answer admission. The request document may exist before its first sleep commits.
	const accepted = await harness.commit(async (tx) => {
		const item = (await tx.doc(QuestionsDoc)).items.find((q) => q.id === id);
		if (!item || item.state !== "pending") return false;
		if (now() >= item.deadline) {
			item.state = "assumed";
			item.answer = item.recommended;
			return false;
		}
		return true;
	}, context);
	if (!accepted) return "closed" as const;
	const task = await harness.getTask(question.taskId as TaskId, context);
	if (
		!task ||
		task.state.status === "terminal" ||
		task.state.status === "completing"
	)
		return "closed" as const;
	return harness.signal(
		question.taskId as TaskId,
		Answer,
		signalKey(id),
		{ answer },
		context,
	);
}
