import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { readKeychainToken, readTelegramConfig } from "./telegram.ts";

export async function sendTelegramTest(
	fetcher: typeof fetch,
	token: string,
	allowedUserId: number,
) {
	const response = await fetcher(
		`https://api.telegram.org/bot${token}/sendMessage`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				chat_id: allowedUserId,
				text: "missiond Telegram bridge test notification",
			}),
		},
	);
	if (!response.ok) throw new Error("Telegram test notification failed");
	const result = (await response.json()) as { ok?: boolean };
	if (!result.ok) throw new Error("Telegram test notification failed");
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		if (process.argv.length !== 3 || process.argv[2] !== "--send")
			throw new Error("Usage: node src/daemon/telegram-test.ts --send");
		const directory =
			process.env.MISSIOND_DATA_DIR ?? join(homedir(), ".missiond");
		const config = await readTelegramConfig(join(directory, "telegram.json"));
		if (!config) throw new Error("Telegram is not configured");
		const token = await readKeychainToken(userInfo().username);
		if (!token) throw new Error("Telegram token is unavailable in Keychain");
		await sendTelegramTest(fetch, token, config.allowedUserId);
		console.log(
			"Telegram test notification sent to configured allowlisted user.",
		);
	} catch (error) {
		console.error(
			error instanceof Error && error.message.startsWith("Usage:")
				? error.message
				: "Telegram test notification failed; check configuration and Keychain entry.",
		);
		process.exitCode = 1;
	}
}
