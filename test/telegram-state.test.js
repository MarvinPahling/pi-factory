import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { openEngine } from "../src/engine/index.ts";

test("durable Telegram offset and send reservation survive reopen; concurrent reservation is single-winner", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-tg-state-"));
	const path = join(directory, "engine.sqlite");
	let engine = await openEngine({
		storage: { kind: "sqlite", path },
		models: createModels(),
	});
	try {
		await engine.telegram.setOffset(42);
		await engine.telegram.bindFreeTextQuestion("q-1");
		expect(await engine.telegram.freeTextQuestion()).toBe("q-1");
		await engine.telegram.bindFreeTextQuestion(undefined);
		expect(await engine.telegram.freeTextQuestion()).toBeUndefined();
		const [first, second] = await Promise.all([
			engine.telegram.reserveSend("notice-1"),
			engine.telegram.reserveSend("notice-1"),
		]);
		expect([first, second].filter(Boolean)).toHaveLength(1);
		await engine.close();
		engine = await openEngine({
			storage: { kind: "sqlite", path },
			models: createModels(),
		});
		expect(await engine.telegram.offset()).toBe(42);
		expect(await engine.telegram.reserveSend("notice-1")).toBe(false);
	} finally {
		await engine.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("SIGKILL/reopen retains Telegram offset and reserved send intent", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-tg-crash-"));
	const path = join(directory, "engine.sqlite");
	try {
		const child = spawnSync(
			process.execPath,
			["test/fixtures/telegram-state-crash.mjs", path],
			{ encoding: "utf8" },
		);
		expect(child.signal).toBe("SIGKILL");
		const engine = await openEngine({
			storage: { kind: "sqlite", path },
			models: createModels(),
		});
		try {
			expect(await engine.telegram.offset()).toBe(91);
			expect(await engine.telegram.reserveSend("crash-send")).toBe(false);
		} finally {
			await engine.close();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
