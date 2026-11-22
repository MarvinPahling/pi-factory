import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
	authenticated,
	createTelegramBridge,
	readTelegramConfig,
} from "../src/daemon/telegram.ts";
import { sendTelegramTest } from "../src/daemon/telegram-test.ts";

function bombContent(update) {
	Object.defineProperty(update.message, "text", {
		get() {
			throw new Error("unauthorized content read");
		},
	});
	return update;
}

test("unauthorized senders and group chats are rejected before accessing message text or callback data", () => {
	expect(
		authenticated(
			bombContent({ message: { from: { id: 9 }, chat: { type: "private" } } }),
			10,
		),
	).toBeUndefined();
	expect(
		authenticated(
			bombContent({ message: { from: { id: 10 }, chat: { type: "group" } } }),
			10,
		),
	).toBeUndefined();
	const callback = { from: { id: 9 }, message: { chat: { type: "private" } } };
	Object.defineProperty(callback, "data", {
		get() {
			throw new Error("unauthorized callback read");
		},
	});
	expect(authenticated({ callback_query: callback }, 10)).toBeUndefined();
});

test("Telegram config requires a current-user regular file with exact 0600 permissions and numeric allowlist", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-tg-config-"));
	try {
		const file = join(directory, "telegram.json");
		await writeFile(file, JSON.stringify({ allowedUserId: 123 }), {
			mode: 0o600,
		});
		expect(await readTelegramConfig(file)).toEqual({ allowedUserId: 123 });
		await chmod(file, 0o644);
		await expect(readTelegramConfig(file)).rejects.toThrow(
			"Unsafe Telegram configuration",
		);
		await chmod(file, 0o600);
		await writeFile(file, JSON.stringify({ allowedUserId: "123" }));
		await expect(readTelegramConfig(file)).rejects.toThrow(
			"Invalid Telegram configuration",
		);
		const link = join(directory, "linked.json");
		await symlink(file, link);
		await expect(readTelegramConfig(link)).rejects.toThrow(
			"Unsafe Telegram configuration",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("test CLI sender uses only the configured allowlisted chat (HTTP injected)", async () => {
	let captured;
	await sendTelegramTest(
		async (url, init) => {
			captured = { url: String(url), body: JSON.parse(init.body) };
			return { ok: true, json: async () => ({ ok: true }) };
		},
		"test-token",
		1234,
	);
	expect(captured.body).toEqual({
		chat_id: 1234,
		text: "missiond Telegram bridge test notification",
	});
	expect(captured.url).toEndWith("/sendMessage");
});

test("injected Telegram poll authenticates before reading content and advances durable offset", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-tg-poll-"));
	const file = join(directory, "telegram.json");
	await writeFile(file, JSON.stringify({ allowedUserId: 10 }), { mode: 0o600 });
	const calls = [];
	let started;
	const admitted = new Promise((resolve) => {
		started = resolve;
	});
	let deliveries = 0;
	let freeTextBinding;
	let processed;
	const allProcessed = new Promise((resolve) => {
		processed = resolve;
	});
	const question = {
		id: "q-23",
		question: "Choose?",
		options: ["Yes", "No"],
		state: "pending",
	};
	const engine = {
		telegram: {
			offset: async () => 0,
			setOffset: async (n) => {
				calls.push(["offset", n]);
				if (n === 11) processed();
			},
			reserveSend: async () => true,
			freeTextQuestion: async () => freeTextBinding,
			bindFreeTextQuestion: async (id) => {
				freeTextBinding = id;
			},
		},
		missions: {
			start: async (request) => {
				calls.push(["start", request]);
				deliveries++;
				started();
				return "mission-1";
			},
			list: async () => [
				{ id: "mission-1", conversationId: 1, phase: "run", report: "" },
			],
		},
		questions: async () => [question],
		answerQuestion: async (id, answer) => {
			calls.push(["option", id, answer]);
			return "delivered";
		},
		answerTelegramQuestion: async (id, answer) => {
			calls.push(["free-answer", id, answer]);
			return "delivered";
		},
	};
	let fetchCount = 0;
	const fetcher = async (url, init) => {
		if (String(url).endsWith("/answerCallbackQuery"))
			throw new Error("expired callback acknowledgment");
		if (!String(url).endsWith("/getUpdates"))
			return { ok: true, json: async () => ({ ok: true, result: true }) };
		if (fetchCount === 0) {
			fetchCount++;
			throw new Error("injected network failure");
		}
		const pollNumber = fetchCount++;
		if (pollNumber > 1)
			await new Promise((resolve) =>
				init.signal.addEventListener("abort", resolve, { once: true }),
			);
		const rejected = bombContent({
			update_id: 6,
			message: { from: { id: 11 }, chat: { type: "private", id: 11 } },
		});
		const accepted = {
			update_id: 7,
			message: {
				from: { id: 10 },
				chat: { type: "private", id: 10 },
				text: "/mission /tmp/repo\nBuild it",
			},
		};
		const option = {
			update_id: 8,
			callback_query: {
				id: "cb-1",
				from: { id: 10 },
				message: { chat: { type: "private", id: 10 } },
				data: "q-23:1",
			},
		};
		const free = {
			update_id: 9,
			callback_query: {
				id: "cb-2",
				from: { id: 10 },
				message: { chat: { type: "private", id: 10 } },
				data: "free:q-23",
			},
		};
		const freeText = {
			update_id: 10,
			message: {
				from: { id: 10 },
				chat: { type: "private", id: 10 },
				text: "my own answer",
			},
		};
		return {
			ok: true,
			json: async () => ({
				ok: true,
				result:
					pollNumber === 1 ? [rejected, accepted, option, free, freeText] : [],
			}),
		};
	};
	let bridge;
	try {
		bridge = await createTelegramBridge({
			directory,
			engine,
			keychain: async (account) => {
				expect(account).toBe(userInfo().username);
				return "fake";
			},
			fetch: fetcher,
			delay: async (ms) => {
				expect(ms).toBe(1000);
			},
		});
		await Promise.race([
			admitted,
			new Promise((_, reject) =>
				setTimeout(() => reject(new Error("poll timed out")), 3000),
			),
		]);
		await allProcessed;
		await bridge.close();
		expect(deliveries).toBe(1);
		expect(calls.find((call) => call[0] === "start")[1]).toMatchObject({
			requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
			repo: "/tmp/repo",
			prompt: "Build it",
		});
		expect(calls).toContainEqual(["offset", 11]);
		expect(calls).toContainEqual(["option", "q-23", "No"]);
		expect(calls).toContainEqual(["free-answer", "q-23", "my own answer"]);
	} finally {
		await bridge?.close();
		await rm(directory, { recursive: true, force: true });
	}
});
