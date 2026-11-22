import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../src/engine/index.ts";

test("follow-up config snapshot survives SQLite close and reopen", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-config-followup-"));
	const repo = join(dir, "repo");
	const db = join(dir, "engine.sqlite");
	const root = join(dir, "trees");
	let engine;
	const makeModels = () => {
		const models = createModels();
		const faux = fauxProvider();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("Parent complete")]);
		return models;
	};
	try {
		execFileSync("git", ["init", repo]);
		await writeFile(
			join(repo, ".missions.toml"),
			'[checks]\ncheck = "echo base"\n',
		);
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", [
			"-C",
			repo,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-m",
			"base",
		]);
		engine = await openEngine({
			models: makeModels(),
			storage: { kind: "sqlite", path: db },
			missions: { worktreeRoot: root },
		});
		const parentId = await engine.missions.start({
			requestId: "parent",
			repo,
			prompt: "complete parent",
			model: { provider: "faux", modelId: "faux-1" },
		});
		await engine.missions.wait(parentId);
		await engine.close();
		engine = await openEngine({
			models: makeModels(),
			storage: { kind: "sqlite", path: db },
			missions: { worktreeRoot: root, beforeRun: async () => false },
		});
		const childId = await engine.missions.followUp(
			parentId,
			"follow-up",
			"continue",
		);
		const beforeClose = (await engine.missions.list()).find(
			(mission) => mission.id === childId,
		);
		expect(beforeClose.configSnapshot.status).toBe("valid");
		expect(beforeClose.configSnapshot.config.checks).toEqual([
			{ name: "check", command: "echo base" },
		]);
		await engine.close();
		engine = await openEngine({
			models: makeModels(),
			storage: { kind: "sqlite", path: db },
			missions: { worktreeRoot: root, beforeRun: async () => false },
		});
		const afterReopen = (await engine.missions.list()).find(
			(mission) => mission.id === childId,
		);
		expect(afterReopen.configSnapshot).toEqual(beforeClose.configSnapshot);
		expect(afterReopen.parentMissionId).toBe(parentId);
		expect(afterReopen.phase).toBe("queued");
		expect(await engine.missions.followUp(parentId, "follow-up", "retry")).toBe(
			childId,
		);
	} finally {
		await engine?.close();
		await rm(dir, { recursive: true, force: true });
	}
});
