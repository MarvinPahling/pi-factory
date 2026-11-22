import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	lstat,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { FileAuthStorageBackend } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import {
	createMissionModels,
	openEngine,
	piCredentialStore,
} from "../src/engine/index.ts";

test("Pi auth storage persists serialized refreshes with private permissions and non-secret metadata", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-auth-"));
	try {
		const path = join(dir, "auth.json");
		await writeFile(
			path,
			JSON.stringify({ test: { type: "api_key", key: "test-secret" } }),
		);
		const a = piCredentialStore(path),
			b = piCredentialStore(path);
		await Promise.all([
			a.modify("test", async (current) => ({
				...current,
				key: `${current.key}-a`,
			})),
			b.modify("other", async () => ({ type: "api_key", key: "other-secret" })),
		]);
		expect((await b.read("test")).key).toBe("test-secret-a");
		expect(JSON.stringify(await a.list())).not.toContain("secret");
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(JSON.parse(await readFile(path, "utf8")).other.type).toBe("api_key");
		expect(createMissionModels(path).getProvider("openai-codex")).toBeDefined();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("unavailable model and auth return actionable safe errors before admitting missions", async () => {
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	const engine = await openEngine({ models, storage: { kind: "memory" } });
	const input = {
		requestId: "failure",
		repo: "/not-used",
		prompt: "test",
		model: { provider: "missing", modelId: "unknown" },
	};
	try {
		await expect(engine.missions.start(input)).rejects.toThrow(
			"Unavailable model missing/unknown",
		);
		models.getAuth = async () => {
			throw new Error("secret-token-must-not-escape");
		};
		await expect(
			engine.missions.start({
				...input,
				model: { provider: "faux", modelId: "faux-1" },
			}),
		).rejects.toThrow(
			"Authentication unavailable for faux; sign in with Pi or configure provider credentials.",
		);
		expect(await engine.missions.list()).toEqual([]);
	} finally {
		await engine.close();
	}
});

test("Pi async lock and symlink aliases share the 30-second stale window", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-pi-lock-"));
	try {
		const target = join(dir, "target.json"),
			alias = join(dir, "auth.json");
		await writeFile(target, "{}");
		await symlink(target, alias);
		const pi = new FileAuthStorageBackend(target);
		let release, acquired;
		const held = new Promise((resolve) => {
			release = resolve;
		});
		const ready = new Promise((resolve) => {
			acquired = resolve;
		});
		const piWrite = pi.withLockAsync(async () => {
			acquired();
			await held;
			return {
				result: undefined,
				next: JSON.stringify({ pi: { type: "api_key", key: "fixture" } }),
			};
		});
		await ready;
		const olderThanMissiondDefaults = new Date(Date.now() - 11_000);
		await utimes(
			`${target}.lock`,
			olderThanMissiondDefaults,
			olderThanMissiondDefaults,
		);
		let entered = false;
		const store = piCredentialStore(alias);
		const missionWrite = store.modify("mission", async () => {
			entered = true;
			return { type: "api_key", key: "fixture" };
		});
		await new Promise((resolve) => setTimeout(resolve, 150));
		const stoleHealthyLock = entered;
		release();
		await piWrite;
		await missionWrite;
		expect(stoleHealthyLock).toBe(false);
		expect((await lstat(alias)).isSymbolicLink()).toBe(true);
		expect((await store.read("pi")).type).toBe("api_key");
		expect(
			Object.keys(JSON.parse(await readFile(target, "utf8"))).sort(),
		).toEqual(["mission", "pi"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("compromised auth lock cannot replace credential storage", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-auth-compromised-"));
	try {
		const path = join(dir, "auth.json");
		await writeFile(path, "{}");
		const store = piCredentialStore(path);
		await expect(
			store.modify("test", async () => {
				await rm(`${path}.lock`, { recursive: true });
				await new Promise((resolve) => setTimeout(resolve, 16_000));
				return { type: "api_key", key: "fixture" };
			}),
		).rejects.toThrow("Pi auth storage lock was compromised");
		expect(await readFile(path, "utf8")).toBe("{}");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 25_000);

test("Pi synchronous contender cannot steal daemon lock during long refresh", async () => {
	const dir = await mkdtemp(join(tmpdir(), "missiond-auth-sync-"));
	try {
		const path = join(dir, "auth.json");
		await writeFile(path, "{}");
		const store = piCredentialStore(path);
		const contender = async () => {
			const child = spawn("node", ["test/fixtures/pi-sync-auth.mjs", path], {
				stdio: ["ignore", "pipe", "inherit"],
			});
			let output = "";
			child.stdout.on("data", (chunk) => {
				output += chunk;
			});
			const [code] = await once(child, "exit");
			expect(code).toBe(0);
			return output.trim();
		};
		await store.modify("mission", async () => {
			// Old 15-second heartbeat leaves Pi's default 10-second stale window open.
			await new Promise((resolve) => setTimeout(resolve, 11_000));
			expect(await contender()).toBe("locked");
			return { type: "api_key", key: "fixture" };
		});
		expect(await contender()).toBe("acquired");
		expect(
			Object.keys(JSON.parse(await readFile(path, "utf8"))).sort(),
		).toEqual(["mission", "pi"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 20_000);
