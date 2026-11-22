export interface MissionConfig {
	target: "main";
	checks: { name: string; command: string }[];
	budgets: { wallTimeMs: number; reviewRounds: number; workerTurns?: number };
	prompt: string;
	mcp: string[];
	models: Record<string, string>;
}

function parseValue(raw: string): string | string[] | number {
	const value = raw.trim();
	if (value.startsWith('"""')) {
		if (value.indexOf('"""', 3) !== value.length - 3 || value.length < 6)
			throw new Error("Invalid multiline string");
		return value.slice(3, -3);
	}
	if (value.startsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(value);
			if (typeof parsed !== "string") throw new Error("Expected string");
			return parsed;
		} catch {
			throw new Error("Invalid TOML string");
		}
	}
	if (value.startsWith("[")) {
		if (!value.endsWith("]")) throw new Error("Invalid TOML array");
		const inner = value.slice(1, -1).trim();
		if (!inner) return [];
		const items: string[] = [];
		let current = "";
		let quoted = false;
		let escaped = false;
		for (const character of inner) {
			if (escaped) {
				current += character;
				escaped = false;
				continue;
			}
			if (character === "\\" && quoted) {
				current += character;
				escaped = true;
				continue;
			}
			if (character === '"') quoted = !quoted;
			if (character === "," && !quoted) {
				items.push(current.trim());
				current = "";
			} else current += character;
		}
		if (quoted) throw new Error("Invalid TOML array string");
		items.push(current.trim());
		return items.map((item) => {
			const parsed = parseValue(item);
			if (typeof parsed !== "string")
				throw new Error("Arrays must contain strings");
			return parsed;
		});
	}
	if (/^-?(0|[1-9][0-9]*)$/.test(value)) return Number(value);
	throw new Error(`Unsupported TOML value: ${value}`);
}

export function parseMissionConfig(source: string): MissionConfig {
	const raw: Record<string, Record<string, unknown>> = {
		root: {},
		checks: {},
		budgets: {},
		mcp: {},
		models: {},
	};
	let section = "root";
	const seenTables = new Set<string>();
	const lines = source.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const sourceLine = lines[index];
		if (sourceLine === undefined) continue;
		const line = sourceLine.trim();
		if (!line || line.startsWith("#")) continue;
		if (line.startsWith("[")) {
			const match = /^\[(checks|budgets|mcp|models)\]$/.exec(line);
			const table = match?.[1];
			if (!table || seenTables.has(table))
				throw new Error(`Invalid or duplicate table on line ${index + 1}`);
			seenTables.add(table);
			section = table;
			continue;
		}
		const assignment = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.*)$/.exec(line);
		if (!assignment) throw new Error(`Invalid assignment on line ${index + 1}`);
		const key = assignment[1];
		const rawValue = assignment[2];
		const sectionValues = raw[section];
		if (!key || rawValue === undefined || !sectionValues)
			throw new Error(`Invalid assignment on line ${index + 1}`);
		if (Object.hasOwn(sectionValues, key))
			throw new Error(`Duplicate key: ${key}`);
		let valueText = rawValue;
		if (valueText.startsWith('"""') && !valueText.slice(3).includes('"""')) {
			const parts = [valueText.slice(3)];
			let closed = false;
			while (++index < lines.length) {
				const next = lines[index];
				if (next === undefined) break;
				const end = next.indexOf('"""');
				if (end >= 0) {
					const trailing = next.slice(end + 3).trim();
					if (trailing && !trailing.startsWith("#"))
						throw new Error("Invalid data after multiline string");
					parts.push(next.slice(0, end));
					closed = true;
					break;
				}
				parts.push(next);
			}
			if (!closed) throw new Error("Unclosed multiline string");
			valueText = `"""${parts.join("\n")}"""`;
		} else {
			// Strip comments only outside basic strings.
			let quoted = false;
			let escaped = false;
			let end = valueText.length;
			for (let i = 0; i < valueText.length; i++) {
				const c = valueText.charAt(i);
				if (escaped) {
					escaped = false;
					continue;
				}
				if (c === "\\" && quoted) {
					escaped = true;
					continue;
				}
				if (c === '"') quoted = !quoted;
				if (c === "#" && !quoted) {
					end = i;
					break;
				}
			}
			valueText = valueText.slice(0, end).trim();
		}
		Object.defineProperty(sectionValues, key, {
			value: parseValue(valueText),
			enumerable: true,
		});
	}
	const allowed: Record<string, string[]> = {
		root: ["target", "prompt"],
		checks: [],
		budgets: ["wall_time", "review_rounds", "worker_turns"],
		mcp: ["enable"],
		models: ["orchestrator", "planner", "worker", "reviewer"],
	};
	for (const [table, entries] of Object.entries(raw)) {
		for (const [key, value] of Object.entries(entries)) {
			if (table === "checks") {
				if (
					!/^[A-Za-z0-9_-]+$/.test(key) ||
					typeof value !== "string" ||
					!value.trim()
				)
					throw new Error(`Invalid check: ${key}`);
			} else if (!allowed[table]?.includes(key))
				throw new Error(`Unknown key: ${table}.${key}`);
		}
	}
	const root = raw.root;
	const checksRaw = raw.checks;
	const budgetRaw = raw.budgets;
	const mcpTable = raw.mcp;
	const modelsTable = raw.models;
	if (!root || !checksRaw || !budgetRaw || !mcpTable || !modelsTable)
		throw new Error("Configuration parser invariant failed");
	if (Object.keys(checksRaw).length === 0)
		throw new Error("[checks] must contain at least one check");
	if (root.target !== undefined && root.target !== "main")
		throw new Error("target must be main");
	if (root.prompt !== undefined && typeof root.prompt !== "string")
		throw new Error("prompt must be a string");
	let wallTimeMs = 7_200_000;
	if (budgetRaw.wall_time !== undefined) {
		if (typeof budgetRaw.wall_time !== "string")
			throw new Error("wall_time must be a duration string");
		const m = /^(\d+)(s|m|h)$/.exec(budgetRaw.wall_time);
		const amount = m?.[1];
		const unit = m?.[2];
		const unitMs = { s: 1000, m: 60_000, h: 3_600_000 }[
			unit as "s" | "m" | "h"
		];
		if (!amount || !unitMs || Number(amount) <= 0)
			throw new Error("Invalid wall_time");
		wallTimeMs = Number(amount) * unitMs;
		if (!Number.isSafeInteger(wallTimeMs))
			throw new Error("wall_time exceeds the supported duration");
	}
	const positive = (key: string): number | undefined => {
		const value = budgetRaw[key];
		if (value === undefined) return undefined;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
			throw new Error(`${key} must be a positive integer`);
		return value;
	};
	const mcpRaw = mcpTable.enable ?? [];
	if (
		!Array.isArray(mcpRaw) ||
		!mcpRaw.every((item) => typeof item === "string")
	)
		throw new Error("mcp.enable must be a string array");
	const models: Record<string, string> = {};
	for (const [key, value] of Object.entries(modelsTable)) {
		if (typeof value !== "string")
			throw new Error(`models.${key} must be a string`);
		models[key] = value;
	}
	const reviewRounds = positive("review_rounds") ?? 2;
	return {
		target: "main",
		checks: Object.entries(checksRaw).map(([name, command]) => ({
			name,
			command: command as string,
		})),
		budgets: {
			wallTimeMs,
			reviewRounds,
			...(positive("worker_turns") === undefined
				? {}
				: { workerTurns: positive("worker_turns") }),
		},
		prompt: (root.prompt as string | undefined) ?? "",
		mcp: mcpRaw as string[],
		models,
	};
}

export interface ReviewerVerdict {
	verdict: "approve" | "revise";
	findings: string[];
}
export function parseReviewerVerdict(text: string): ReviewerVerdict {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("Reviewer output is not a JSON verdict");
	}
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid reviewer verdict");
	const object = value as Record<string, unknown>;
	if (
		Object.keys(object).sort().join(",") !== "findings,verdict" ||
		(object.verdict !== "approve" && object.verdict !== "revise") ||
		!Array.isArray(object.findings) ||
		!object.findings.every((finding) => typeof finding === "string")
	)
		throw new Error("Invalid reviewer verdict");
	if (object.verdict === "approve" && object.findings.length)
		throw new Error("Approved verdict cannot include findings");
	return { verdict: object.verdict, findings: object.findings };
}
