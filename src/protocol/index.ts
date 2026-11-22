export const MAX_REQUEST_BYTES = 65536;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export type Request = {
	id: string;
	op:
		| "list"
		| "status"
		| "start"
		| "watch"
		| "unwatch"
		| "steer"
		| "followUp"
		| "abort"
		| "questions"
		| "answer";
	missionId?: string;
	questionId?: string;
	answer?: string;
	requestId?: string;
	repo?: string;
	prompt?: string;
	content?: string;
	model?: { provider: string; modelId: string };
};
export type Response =
	| { id: string; ok: true; result: unknown }
	| { id: string; ok: false; error: string };
export type ViewEvent = {
	event: "viewState";
	id: string;
	missionId: string;
	viewState: unknown;
	ops: unknown[];
};
/** Newline-delimited UTF-8 JSON. Unknown fields are rejected, not forwarded to the engine. */
export function parseRequest(value: unknown): Request {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid request");
	const v = value as Record<string, unknown>;
	const text = (key: string, max: number) =>
		typeof v[key] === "string" &&
		(v[key] as string).trim().length > 0 &&
		(v[key] as string).length <= max;
	if (!text("id", 128) || typeof v.op !== "string")
		throw new Error("Invalid request");
	const fields: Record<string, string[]> = {
		list: [],
		status: ["missionId"],
		start: ["requestId", "repo", "prompt", "model"],
		watch: ["missionId"],
		unwatch: [],
		steer: ["missionId", "requestId", "content"],
		followUp: ["missionId", "requestId", "content"],
		abort: ["missionId", "requestId"],
		questions: ["missionId"],
		answer: ["questionId", "answer"],
	};
	const allowed = fields[v.op];
	if (
		!allowed ||
		Object.keys(v).some((k) => !["id", "op", ...allowed].includes(k))
	)
		throw new Error("Invalid request");
	for (const key of allowed) {
		if (key === "model") continue;
		if (
			!text(
				key,
				key === "content" || key === "prompt"
					? 32768
					: key === "answer"
						? 4096
						: key === "repo"
							? 4096
							: 128,
			)
		)
			throw new Error("Invalid request");
	}
	if (v.model !== undefined) {
		const m = v.model as Record<string, unknown>;
		if (
			!m ||
			typeof m !== "object" ||
			Array.isArray(m) ||
			Object.keys(m).sort().join(",") !== "modelId,provider" ||
			![m.provider, m.modelId].every(
				(x) => typeof x === "string" && x.length > 0 && x.length <= 256,
			)
		)
			throw new Error("Invalid model");
	}
	return v as Request;
}
