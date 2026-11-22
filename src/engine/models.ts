import { renameSync } from "node:fs";
import { mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	type Credential,
	type CredentialStore,
	createModels,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import lockfile from "proper-lockfile";

/** Pi-compatible auth.json. Refresh writes are locked and atomic; secrets never enter durable state. */
export function piCredentialStore(
	path = join(homedir(), ".pi", "agent", "auth.json"),
): CredentialStore {
	let canonical: Promise<string> | undefined;
	function target() {
		canonical ??= (async () => {
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			try {
				await writeFile(path, "{}", { flag: "wx", mode: 0o600 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			return realpath(path);
		})();
		return canonical;
	}
	async function load(): Promise<Record<string, Credential>> {
		try {
			return JSON.parse(await readFile(await target(), "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw new Error(
				"Cannot read Pi auth storage; check permissions and JSON format.",
			);
		}
	}
	async function change<T>(
		fn: (values: Record<string, Credential>) => Promise<T>,
	): Promise<T> {
		const resolved = await target();
		let compromised: Error | undefined;
		const check = () => {
			if (compromised) throw new Error("Pi auth storage lock was compromised");
		};
		const release = await lockfile.lock(resolved, {
			realpath: false,
			stale: 30_000,
			// Pi's synchronous readers use proper-lockfile's 10-second stale default.
			update: 2_000,
			onCompromised: (error) => {
				compromised = error;
			},
			retries: { retries: 20, minTimeout: 50, maxTimeout: 500 },
		});
		const temporary = `${resolved}.${crypto.randomUUID()}.tmp`;
		try {
			check();
			const values = await load();
			const result = await fn(values);
			check();
			await writeFile(temporary, JSON.stringify(values), { mode: 0o600 });
			check();
			// No asynchronous gap between the ownership check and replacement.
			renameSync(temporary, resolved);
			return result;
		} finally {
			await unlink(temporary).catch(() => {});
			await release().catch((error) => {
				if (!compromised) throw error;
			});
		}
	}
	return {
		read: async (provider) => (await load())[provider],
		list: async () =>
			Object.entries(await load()).map(([providerId, value]) => ({
				providerId,
				type: value.type,
			})),
		modify: async (provider, fn) =>
			change(async (values) => {
				const value = await fn(values[provider]);
				if (value !== undefined) values[provider] = value;
				return values[provider];
			}),
		delete: async (provider) =>
			change(async (values) => {
				delete values[provider];
			}),
	};
}
export function createMissionModels(authPath?: string) {
	const models = createModels({ credentials: piCredentialStore(authPath) });
	models.setProvider(openaiCodexProvider());
	models.setProvider(anthropicProvider());
	return models;
}
