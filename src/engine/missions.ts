import { execFile } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	AssistantEntry,
	type ConversationId,
	configure,
	defineDoc,
	type Harness,
	type SubmissionId,
} from "@earendil-works/pi-durable";
import { type MissionConfig, parseMissionConfig } from "./checks.ts";
import {
	appendQuestionAssumptions,
	createAskUserTool,
	listQuestions,
} from "./questions.ts";
import {
	type RoleModels,
	RolesDoc,
	RoleTools,
	selectRoleModels,
} from "./roles.ts";

export class MissionInputError extends Error {}

export type MissionConfigSnapshot =
	| { status: "missing" }
	| { status: "valid"; config: MissionConfig & Record<string, JsonValue> }
	| { status: "invalid"; diagnostic: string };
export type Mission = {
	id: string;
	requestId: string;
	repo: string;
	prompt: string;
	branch: string;
	worktree: string;
	base: string;
	/** Optional for compatibility with existing missiond.mission v1 records. */
	configSnapshot?: MissionConfigSnapshot;
	model: { provider: string; modelId: string };
	roleModels?: RoleModels;
	automaticReviewer?: boolean;
	parentMissionId?: string;
	abortRequestIds?: string[];
	steeringIds?: number[];
	cancelled?: boolean;
	phase:
		| "queued"
		| "prepare"
		| "run"
		| "commit"
		| "aborting"
		| "done"
		| "failed";
	conversationId: number | null;
	report: string;
};
export type MissionStart = Pick<Mission, "requestId" | "repo" | "prompt"> & {
	model?: Mission["model"];
};
export type MissionOptions = {
	worktreeRoot?: string;
	roleModels?: Partial<RoleModels>;
	reviewerAvailable?: () => Promise<boolean>;
	/** Host must persist execution ownership before allowing external effects. False parks FIFO. */
	beforeRun?: (missionId: string) => Promise<boolean>;
};
export interface Missions {
	start(input: MissionStart): Promise<string>;
	list(): Promise<Mission[]>;
	abort(id: string, requestId: string): Promise<void>;
	followUp(id: string, requestId: string, prompt: string): Promise<string>;
	wait(id: string): Promise<Mission>;
}
const MissionsDoc = defineDoc<{ items: Mission[] }>({
	kind: "missiond.mission",
	version: 1,
	scope: "session",
	initial: () => ({ items: [] }),
	checkpointWhen: () => true,
});
const context = BACKGROUND_CONTEXT;
const exec = promisify(execFile);
const MAX_CONFIG_BYTES = 64 * 1024;
async function git(repo: string, ...args: string[]) {
	return (
		await exec("git", ["-C", repo, ...args], {
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		})
	).stdout.trim();
}

async function snapshotConfig(
	repo: string,
	base: string,
): Promise<MissionConfigSnapshot> {
	let entry: string;
	try {
		({ stdout: entry } = await exec(
			"git",
			[
				"-C",
				repo,
				"ls-tree",
				"-z",
				"--name-only",
				base,
				"--",
				".missions.toml",
			],
			{ env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8" },
		));
	} catch {
		return {
			status: "invalid",
			diagnostic:
				"Configuration could not be read from the persisted base commit.",
		};
	}
	if (!entry) return { status: "missing" };
	let source: string;
	try {
		({ stdout: source } = await exec(
			"git",
			["-C", repo, "show", `${base}:.missions.toml`],
			{
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
				encoding: "utf8",
				maxBuffer: MAX_CONFIG_BYTES + 1,
			},
		));
	} catch (error) {
		return {
			status: "invalid",
			diagnostic:
				(error as NodeJS.ErrnoException).code ===
				"ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
					? "Configuration exceeds the 64 KiB limit."
					: "Configuration could not be read from the persisted base commit.",
		};
	}
	if (Buffer.byteLength(source, "utf8") > MAX_CONFIG_BYTES)
		return {
			status: "invalid",
			diagnostic: "Configuration exceeds the 64 KiB limit.",
		};
	try {
		return {
			status: "valid",
			config: parseMissionConfig(source) as MissionConfig &
				Record<string, JsonValue>,
		};
	} catch {
		// Parser errors can echo attacker-controlled values. Persist only this fixed diagnostic.
		return {
			status: "invalid",
			diagnostic:
				"Configuration is invalid (unsupported or malformed .missions.toml).",
		};
	}
}

/** Serialized durable queue. Every external phase reconciles its persisted intent on reopen. */
export async function openMissions(
	harness: Harness,
	models: Models,
	options: MissionOptions,
) {
	await harness.commit(async (tx) => {
		await tx.doc(MissionsDoc);
	}, context);
	const finalizers = new Map<string, Promise<void>>();
	let stopped = false;
	let safetyParked = false;
	let running: Promise<void> | undefined;
	const list = async () =>
		(await harness.snapshot(MissionsDoc, context))?.items ?? [];
	const update = async (id: string, values: Partial<Mission>) =>
		harness.commit(async (tx) => {
			const mission = (await tx.doc(MissionsDoc)).items.find(
				(item) => item.id === id,
			);
			if (!mission) throw new Error("Unknown mission");
			if (!mission.cancelled) Object.assign(mission, values);
		}, context);
	async function finishAbort(id: string) {
		const m = (await list()).find((m) => m.id === id);
		if (!m || !m.cancelled) return;
		if (m.conversationId !== null) {
			const conversation = await harness.conversation(
				m.conversationId as ConversationId,
				context,
			);
			await conversation?.abort(context);
		}
		// A failed effect has also settled; cancellation still needs its terminal record.
		await finalizers.get(id)?.catch(() => {});
		await harness.commit(async (tx) => {
			const item = (await tx.doc(MissionsDoc)).items.find((m) => m.id === id);
			if (item) {
				item.phase = "failed";
				item.report =
					"Mission cancelled by client. Retained branch/worktree; no further finalization.";
			}
		}, context);
	}
	async function run(m: Mission) {
		m = (await list()).find((item) => item.id === m.id) ?? m;
		if (m.cancelled) {
			await finishAbort(m.id);
			return;
		}
		if (m.phase === "queued") {
			await update(m.id, { phase: "prepare" });
			m = (await list()).find((item) => item.id === m.id) ?? m;
			if (m.cancelled) return;
		}
		if (m.phase === "prepare") {
			await mkdir(resolve(m.worktree, ".."), { recursive: true, mode: 0o700 });
			const trees = await git(m.repo, "worktree", "list", "--porcelain");
			if (
				!trees
					.split("\n\n")
					.some(
						(block) =>
							block.startsWith(`worktree ${m.worktree}\n`) &&
							block.includes(`branch refs/heads/${m.branch}`),
					)
			) {
				// Never reset a branch or remove an existing directory when reconciling a crash.
				let exists = false;
				try {
					await git(m.repo, "show-ref", "--verify", `refs/heads/${m.branch}`);
					exists = true;
				} catch {
					/* Missing branch: create it from the persisted base. */
				}
				await git(
					m.repo,
					"worktree",
					"add",
					...(exists ? [] : ["-b", m.branch]),
					m.worktree,
					exists ? m.branch : m.base,
				);
			}
			const instructions = [
				"Work only in this mission worktree. Implement and test the request. Never merge, push, delete branches, or change the user's checkout. Finish with a concise report of changes, checks and risks. Tool preferences: rg, fd, uv, bun, podman.",
			];
			for (const name of ["AGENTS.md", "CLAUDE.md"]) {
				try {
					instructions.push(
						`${name}:\n${await readFile(join(m.worktree, name), "utf8")}`,
					);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			await harness.commit(async (tx) => {
				const doc = await tx.doc(MissionsDoc);
				const item = doc.items.find((item) => item.id === m.id);
				if (!item) throw new Error("Unknown mission");
				if (item.cancelled) return;
				const created = await tx.createConversation({
					ownership: { kind: "ownerless" },
				});
				await configure(tx, created.id, {
					model: m.roleModels?.orchestrator ?? m.model,
					tools: [...(RoleTools.tools ?? []), createAskUserTool()],
					cwd: m.worktree,
					instructions:
						instructions.join("\n\n") +
						"\nYou are the orchestrator. Delegate planning first, then implementation workers with fresh detailed briefs, then independent review. Use delegate_roles and await each batch. Only read-only inspections may run in parallel. Incorporate review findings before reporting. Do not claim checks you did not run.",
				});
				const roles = await tx.doc(RolesDoc, created.id);
				roles.models = m.roleModels ?? null;
				roles.automaticReviewer = m.automaticReviewer ?? false;
				roles.instructions = instructions.join("\n\n");
				item.conversationId = created.id;
				item.phase = "run";
			}, context);
			const prepared = (await list()).find((item) => item.id === m.id);
			if (!prepared) throw new Error("Unknown mission");
			m = prepared;
		}
		if (m.cancelled) return;
		if (m.phase === "run") {
			const conversation = await harness.conversation(
				m.conversationId as ConversationId,
				context,
			);
			if (!conversation) throw new Error("Unknown mission conversation");
			const submission = await conversation.submit(
				{ type: "input", content: m.prompt, requestId: `mission:${m.id}` },
				context,
			);
			let result = await submission.wait(context);
			// Admission IDs are persisted atomically with steering, including across restart.
			await conversation.waitForIdle(context);
			if (stopped || (await list()).find((item) => item.id === m.id)?.cancelled)
				return;
			const current = (await list()).find((item) => item.id === m.id);
			for (const id of current?.steeringIds ?? []) {
				const steer = await harness.submission(id as SubmissionId, context);
				if (!steer) throw new Error("Missing accepted steering submission");
				const settled = await steer.wait(context);
				if (result.status === "done") result = settled;
			}
			if (result.status !== "done" || result.type !== "input") {
				await harness.commit(async (tx) => {
					const item = (await tx.doc(MissionsDoc)).items.find(
						(item) => item.id === m.id,
					);
					if (
						!item ||
						item.cancelled ||
						(item.steeringIds?.length ?? 0) !==
							(current?.steeringIds?.length ?? 0)
					)
						return;
					item.phase = "failed";
					item.report =
						"Model run did not finish. Check configured model/auth and conversation state before retrying.";
				}, context);
				return;
			}
			const entry = await harness.commit(
				(tx) => tx.entry(AssistantEntry, result.answer),
				context,
			);
			const message = entry?.model?.[0];
			const reportText =
				message?.role === "assistant"
					? message.content
							.filter((p) => p.type === "text")
							.map((p) => p.text)
							.join("")
					: "";
			const roles = await harness.snapshot(
				RolesDoc,
				m.conversationId as ConversationId,
				context,
			);
			const report = appendQuestionAssumptions(
				reportText,
				await listQuestions(harness, [
					m.conversationId as number,
					...(roles?.children ?? []),
				]),
			);
			const claimed = await harness.commit(async (tx) => {
				const item = (await tx.doc(MissionsDoc)).items.find(
					(item) => item.id === m.id,
				);
				if (
					!item ||
					item.cancelled ||
					(item.steeringIds?.length ?? 0) !==
						(current?.steeringIds?.length ?? 0)
				)
					return false;
				item.phase = "commit";
				item.report = report;
				return true;
			}, context);
			if (!claimed) return;
			m.phase = "commit";
		}
		if (m.phase === "commit") {
			const cancelled = async () =>
				stopped || (await list()).find((item) => item.id === m.id)?.cancelled;
			const finalize = (async () => {
				if (await cancelled()) return;
				if ((await git(m.worktree, "branch", "--show-current")) !== m.branch)
					throw new Error("Mission branch changed");
				if (await cancelled()) return;
				await git(m.worktree, "add", "--all");
				const dirty = await git(m.worktree, "status", "--porcelain");
				const head = await git(m.worktree, "rev-parse", "HEAD");
				if (await cancelled()) return;
				if (dirty || head === m.base)
					await git(
						m.worktree,
						"-c",
						"user.name=missiond",
						"-c",
						"user.email=missiond@localhost",
						"commit",
						"--allow-empty",
						"-m",
						`missiond: ${m.id}`,
					);
				await update(m.id, { phase: "done" });
			})();
			finalizers.set(m.id, finalize);
			try {
				await finalize;
			} finally {
				finalizers.delete(m.id);
			}
		}
	}
	function kick() {
		if (running || stopped || safetyParked) return;
		running = (async () => {
			while (!stopped) {
				const m = (await list()).find(
					(item) => item.phase !== "done" && item.phase !== "failed",
				);
				if (!m) break;
				try {
					if (options.beforeRun && !(await options.beforeRun(m.id))) {
						safetyParked = true;
						await update(m.id, {
							report:
								"Execution safety inspection required: stop the daemon, stop prior commands/descendants and inspect external effects, then restart once with --acknowledge-execution-safety. Never configure automatic acknowledgment.",
						});
						break;
					}
					await run(m);
				} catch {
					if (!stopped)
						await update(m.id, {
							phase: "failed",
							report:
								"Mission failed during isolation or commit. Inspect the retained branch/worktree; verify git access and configured model/auth. No merge or push was attempted.",
						});
				}
			}
		})().finally(async () => {
			running = undefined;
			if (
				!stopped &&
				(await list()).some(
					(item) => item.phase !== "done" && item.phase !== "failed",
				)
			)
				kick();
		});
	}
	async function admit(input: MissionStart, source?: Mission) {
		if (!input.requestId.trim() || !input.prompt.trim())
			throw new Error("requestId and prompt are required");
		const duplicate = (await list()).find(
			(m) => m.requestId === input.requestId,
		);
		if (duplicate) return duplicate.id;
		const roleModels =
			source?.roleModels ??
			(await selectRoleModels(models, options.roleModels, input.model));
		const repo = await realpath(input.repo);
		if (
			source &&
			(source.phase !== "done" ||
				// Admission only inspects metadata; do not launch an fsmonitor hook
				// outside the host's execution ownership gate.
				(await git(
					source.worktree,
					"-c",
					"core.fsmonitor=false",
					"status",
					"--porcelain",
				)))
		)
			throw new MissionInputError(
				"Follow-up requires a completed clean source; steer active work instead",
			);
		const base = await git(source?.worktree ?? repo, "rev-parse", "HEAD");
		const configSnapshot = await snapshotConfig(source?.worktree ?? repo, base);
		const root = resolve(
			options.worktreeRoot ?? join(homedir(), ".missiond", "worktrees"),
		);
		await mkdir(root, { recursive: true, mode: 0o700 });
		const worktreeRoot = await realpath(root);
		const id = crypto.randomUUID();
		const admitted = await harness.commit(async (tx) => {
			const doc = await tx.doc(MissionsDoc);
			const found = doc.items.find((m) => m.requestId === input.requestId);
			if (found) return found.id;
			doc.items.push({
				...input,
				...(source ? { parentMissionId: source.id } : {}),
				model: roleModels.orchestrator,
				roleModels,
				automaticReviewer:
					source?.automaticReviewer ??
					(!input.model && !options.roleModels?.reviewer),
				repo,
				base,
				configSnapshot,
				id,
				branch: `missiond/${id}`,
				worktree: join(worktreeRoot, id),
				phase: "queued",
				conversationId: null,
				report: "",
			});
			return id;
		}, context);
		kick();
		return admitted;
	}
	const api: Missions = {
		list,
		start: (input) => admit(input),
		followUp: async (id, requestId, prompt) => {
			const duplicate = (await list()).find((m) => m.requestId === requestId);
			if (duplicate) return duplicate.id;
			const source = (await list()).find((m) => m.id === id);
			if (!source) throw new Error("Unknown mission");
			return admit({ repo: source.repo, requestId, prompt }, source);
		},
		abort: async (id, requestId) => {
			if (!requestId.trim()) throw new Error("requestId required");
			await harness.commit(async (tx) => {
				const item = (await tx.doc(MissionsDoc)).items.find((m) => m.id === id);
				if (!item) throw new Error("Unknown mission");
				if (item.abortRequestIds?.includes(requestId)) return false;
				item.abortRequestIds ??= [];
				item.abortRequestIds.push(requestId);
				if (item.phase === "done" || item.phase === "failed") return false;
				item.cancelled = true;
				item.phase = "aborting";
				return true;
			}, context);
			await finishAbort(id);
			kick();
		},
		wait: async (id) => {
			if (stopped) throw new Error("Engine closed");
			const watch = await harness.watchDoc(MissionsDoc, context);
			if (!watch) throw new Error("Mission document unavailable");
			try {
				return await new Promise<Mission>((resolve, reject) => {
					const check = (items: Mission[]) => {
						const mission = items.find((item) => item.id === id);
						if (!mission) reject(new Error("Unknown mission"));
						else if (mission.phase === "done" || mission.phase === "failed")
							resolve(mission);
					};
					check(watch.value?.items ?? []);
					watch.start(async (call) => {
						if (call.kind === "value") check(call.value?.items ?? []);
					});
					void watch.closed.then(() => reject(new Error("Engine closed")));
					kick();
				});
			} finally {
				await watch.stop();
			}
		},
	};
	// Recovered conversation tasks can resume as soon as the harness starts.
	// Establish the host barrier before resuming or reconciling even an abort.
	for (const item of await list()) {
		if (
			item.phase !== "queued" &&
			item.phase !== "done" &&
			item.phase !== "failed"
		) {
			if (options.beforeRun && !(await options.beforeRun(item.id)))
				throw new MissionInputError(
					"Execution safety inspection required before recovery",
				);
		}
		if (item.phase === "aborting") await finishAbort(item.id);
	}
	kick();
	return {
		api,
		submit: async (
			id: ConversationId,
			input: {
				content: string;
				requestId?: string;
				whenBusy?: "steer" | "followUp" | "reject";
				whenIdle?: "reject";
			},
		) => {
			const conversation = await harness.conversation(id, context);
			if (!conversation) throw new Error("Unknown conversation");
			return harness.commit(async (tx) => {
				// Retry acknowledgment must survive terminal state and reopen without admitting work.
				if (input.requestId !== undefined) {
					const existing = await tx.submissionByRequest(id, input.requestId);
					if (existing) return existing.id;
				}
				const mission = (await tx.doc(MissionsDoc)).items.find(
					(m) => m.conversationId === id,
				);
				if (mission && (mission.phase !== "run" || mission.cancelled))
					throw new MissionInputError(
						"Mission is no longer accepting steering",
					);
				const submissionId = await conversation.submit(tx, {
					type: "input",
					...input,
				});
				if (mission) {
					mission.steeringIds ??= [];
					if (!mission.steeringIds.includes(submissionId))
						mission.steeringIds.push(submissionId);
				}
				return submissionId;
			}, context);
		},
		stop: () => {
			stopped = true;
		},
		settled: async () => {
			await running;
		},
	};
}
