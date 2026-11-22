import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openEngine } from "../src/engine/index.ts";

for (const [name, config, expected, secret] of [
	["missing", undefined, "missing", undefined],
	[
		"malformed secret-bearing",
		'password = "dont-leak-this"',
		"invalid",
		"dont-leak-this",
	],
	["oversized", `# ${"x".repeat(65_536)}`, "invalid", undefined],
]) {
	test(`config snapshot records ${name} safely and duplicate admission is stable`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "missiond-config-snapshot-"));
		const git = (...args) =>
			execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
		let engine;
		try {
			git("init");
			git("config", "user.name", "Test");
			git("config", "user.email", "test@example.invalid");
			if (config !== undefined)
				await writeFile(join(dir, ".missions.toml"), config);
			git("add", "-A");
			git("commit", "--allow-empty", "-m", "base");
			const models = createModels();
			models.setProvider(fauxProvider().provider);
			engine = await openEngine({
				models,
				storage: { kind: "memory" },
				missions: {
					worktreeRoot: join(dir, "trees"),
					beforeRun: async () => false,
				},
			});
			const input = {
				requestId: "once",
				repo: dir,
				prompt: "work",
				model: { provider: "faux", modelId: "faux-1" },
			};
			const id = await engine.missions.start(input);
			await writeFile(join(dir, ".missions.toml"), 'password = "dirty-secret"');
			expect(await engine.missions.start({ ...input, prompt: "retry" })).toBe(
				id,
			);
			const mission = (await engine.missions.list()).find(
				(item) => item.id === id,
			);
			expect(mission.configSnapshot.status).toBe(expected);
			if (expected === "invalid") {
				if (secret)
					expect(mission.configSnapshot.diagnostic).not.toContain(secret);
				expect(mission.configSnapshot.diagnostic).not.toContain("dirty-secret");
				expect(mission.configSnapshot.diagnostic.length).toBeLessThan(200);
			}
		} finally {
			await engine?.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
}
