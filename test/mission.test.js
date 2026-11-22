import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../src/engine/index.ts";

test("mission FIFO, duplicate requests, real coding tools and isolated committed report", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-mission-"));
	const git = (...args) =>
		execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
	let engine;
	try {
		git("init");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.invalid");
		await writeFile(join(dir, "file.txt"), "base\n");
		await writeFile(
			join(dir, ".missions.toml"),
			'[checks]\nbase = "bun test"\n',
		);
		git("add", ".");
		git("commit", "-m", "base");
		await writeFile(join(dir, "file.txt"), "dirty user file\n");
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("delegate_roles", {
					role: "planner",
					readOnly: true,
					briefs: ["Plan the request"],
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Plan: implement result.txt and test."),
			fauxAssistantMessage(
				fauxToolCall("delegate_roles", {
					role: "worker",
					readOnly: false,
					briefs: ["Write result.txt and test"],
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("write", { path: "result.txt", content: "implemented\n" }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				fauxToolCall("write", {
					path: ".missions.toml",
					content: '[checks]\nfollowup = "bun run lint"\n',
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Worker implemented and checked."),
			fauxAssistantMessage(
				fauxToolCall("delegate_roles", {
					role: "reviewer",
					readOnly: true,
					briefs: ["Review result.txt and worker checks"],
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Approved with no findings."),
			fauxAssistantMessage("Implemented and reviewed."),
			fauxAssistantMessage("Second mission."),
			fauxAssistantMessage("Follow-up mission."),
		]);
		engine = await openEngine({
			models,
			storage: { kind: "memory" },
			missions: { worktreeRoot: join(dir, "trees") },
		});
		const input = {
			requestId: "one",
			repo: dir,
			prompt: "Implement",
			model: { provider: "faux", modelId: "faux-1" },
		};
		const first = await engine.missions.start(input);
		expect(
			await engine.missions.start({ ...input, prompt: "ignored retry" }),
		).toBe(first);
		const second = await engine.missions.start({ ...input, requestId: "two" });
		const report = await engine.missions.wait(first);
		expect(report.phase).toBe("done");
		expect(report.configSnapshot.status).toBe("valid");
		if (report.configSnapshot.status === "valid")
			expect(report.configSnapshot.config.checks).toEqual([
				{ name: "base", command: "bun test" },
			]);
		expect(report.report).toContain("Implemented");
		expect(await readFile(join(report.worktree, "result.txt"), "utf8")).toBe(
			"implemented\n",
		);
		expect(
			execFileSync("git", ["-C", report.worktree, "status", "--porcelain"], {
				encoding: "utf8",
			}).trim(),
		).toBe("");
		expect(await readFile(join(dir, "file.txt"), "utf8")).toBe(
			"dirty user file\n",
		);
		expect((await engine.missions.wait(second)).phase).toBe("done");
		const followup = await engine.missions.followUp(
			first,
			"follow-up",
			"Continue",
		);
		expect(await engine.missions.followUp(first, "follow-up", "Retry")).toBe(
			followup,
		);
		const followed = await engine.missions.wait(followup);
		expect(followed.configSnapshot.status).toBe("valid");
		if (followed.configSnapshot.status === "valid")
			expect(followed.configSnapshot.config.checks).toEqual([
				{ name: "followup", command: "bun run lint" },
			]);
	} finally {
		await engine?.close();
		await rm(dir, { recursive: true, force: true });
	}
}, 15000);

for (const preparedTree of [false, true]) {
	test(`mission reconciles pre-existing ${preparedTree ? "worktree" : "branch"} intent without duplicates`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "missiond-reconcile-"));
		const git = (...args) =>
			execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
		let engine;
		let random;
		try {
			git("init");
			git(
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"commit",
				"--allow-empty",
				"-m",
				"base",
			);
			const id = "6cdbb8dc-948d-4416-a0db-72b03f29bf30";
			const branch = `missiond/${id}`;
			const root = join(dir, "trees");
			const worktree = join(root, id);
			git("branch", branch);
			if (preparedTree) git("worktree", "add", worktree, branch);
			const faux = fauxProvider();
			const models = createModels();
			models.setProvider(faux.provider);
			faux.setResponses([fauxAssistantMessage("Reconciled")]);
			engine = await openEngine({
				models,
				storage: { kind: "memory" },
				missions: { worktreeRoot: root },
			});
			random = spyOn(crypto, "randomUUID").mockReturnValue(id);
			const admitted = await engine.missions.start({
				requestId: "reconcile",
				repo: dir,
				prompt: "test",
				model: { provider: "faux", modelId: "faux-1" },
			});
			random.mockRestore();
			expect(admitted).toBe(id);
			const mission = await engine.missions.wait(id);
			expect(mission.phase).toBe("done");
			expect(git("branch", "--list", branch)).toContain(branch);
			expect(
				git("worktree", "list", "--porcelain").split(
					`worktree ${mission.worktree}\n`,
				),
			).toHaveLength(2);
		} finally {
			random?.mockRestore();
			await engine?.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
}

async function eventually(fn) {
	for (let i = 0; i < 500; i++) {
		if (await fn()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Condition not reached");
}

for (const failSteering of [false, true]) {
	test(`mission final report evaluates accepted steering (${failSteering ? "failed" : "latest answer"})`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "missiond-steering-"));
		let engine, release;
		try {
			execFileSync("git", ["init", dir]);
			execFileSync("git", [
				"-C",
				dir,
				"-c",
				"user.name=test",
				"-c",
				"user.email=test@test",
				"commit",
				"--allow-empty",
				"-m",
				"base",
			]);
			const faux = fauxProvider(),
				models = createModels();
			models.setProvider(faux.provider);
			let busy = false;
			faux.setResponses([
				async () => {
					busy = true;
					await new Promise((resolve) => {
						release = resolve;
					});
					return fauxAssistantMessage("Original report");
				},
				fauxAssistantMessage(
					failSteering ? "" : "Steered report",
					failSteering
						? { stopReason: "error", errorMessage: "invalid request" }
						: {},
				),
			]);
			engine = await openEngine({
				models,
				storage: { kind: "memory" },
				missions: { worktreeRoot: join(dir, "trees") },
			});
			const id = await engine.missions.start({
				requestId: "steering",
				repo: dir,
				prompt: "work",
				model: { provider: "faux", modelId: "faux-1" },
			});
			await eventually(() => busy);
			const mission = (await engine.missions.list())[0];
			await engine.submit(mission.conversationId, {
				content: "new instructions",
				requestId: "steer",
				whenBusy: "steer",
				whenIdle: "reject",
			});
			release();
			const result = await engine.missions.wait(id);
			expect(result.phase).toBe(failSteering ? "failed" : "done");
			expect(result.report).toBe(
				failSteering
					? "Model run did not finish. Check configured model/auth and conversation state before retrying."
					: "Steered report",
			);
		} finally {
			release?.();
			await engine?.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
}

for (const commitFails of [false, true]) {
	test(`abort waits for already-started git commit before acknowledging cancellation (${commitFails ? "failed effect" : "completed effect"})`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "missiond-finalizer-abort-"));
		let engine;
		const git = (...args) =>
			execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
		try {
			git("init");
			git(
				"-c",
				"user.name=test",
				"-c",
				"user.email=test@test",
				"commit",
				"--allow-empty",
				"-m",
				"base",
			);
			// Hooks are shared with the scratch mission worktree, not a real user repository.
			await writeFile(
				join(dir, ".git/hooks/pre-commit"),
				`#!/bin/sh\ntouch '${dir}/started'\nwhile ! test -e '${dir}/release'; do sleep 0.02; done\nexit ${commitFails ? 1 : 0}\n`,
				{ mode: 0o700 },
			);
			const faux = fauxProvider(),
				models = createModels();
			models.setProvider(faux.provider);
			faux.setResponses([fauxAssistantMessage("Report")]);
			engine = await openEngine({
				models,
				storage: { kind: "memory" },
				missions: { worktreeRoot: join(dir, "trees") },
			});
			const id = await engine.missions.start({
				requestId: "finalize",
				repo: dir,
				prompt: "work",
				model: { provider: "faux", modelId: "faux-1" },
			});
			await eventually(async () => {
				try {
					await readFile(join(dir, "started"));
					return true;
				} catch {
					return false;
				}
			});
			let acknowledged = false;
			const abort = engine.missions.abort(id, "abort").then(() => {
				acknowledged = true;
			});
			const retry = engine.missions.abort(id, "abort");
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(acknowledged).toBe(false);
			await writeFile(join(dir, "release"), "");
			await Promise.all([abort, retry]);
			const mission = await engine.missions.wait(id);
			expect(mission.phase).toBe("failed");
			expect(mission.report).toContain("cancelled");
			const head = git("rev-parse", mission.branch);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(git("rev-parse", mission.branch)).toBe(head);
		} finally {
			await writeFile(join(dir, "release"), "");
			await engine?.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
}
