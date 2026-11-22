import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openDaemon } from "../../src/daemon/server.ts";

const [directory, mode, acknowledgment] = process.argv.slice(2);
try {
	const daemon = await openDaemon({
		directory,
		acknowledgeUncleanShutdown: acknowledgment === "acknowledge",
		open: async () => {
			if (
				(await readFile(join(directory, "daemon.lock"), "utf8")) !== "running\n"
			)
				throw new Error("Engine opened without running marker");
			await appendFile(join(directory, "opens"), "open\n");
			if (mode === "fail-open") throw new Error("Injected open failure");
			if (mode === "shell") {
				const env = new NodeExecutionEnv({ cwd: directory });
				await new Promise((resolve, reject) => {
					void env
						.exec(
							"echo ready; sleep 1; printf orphan > orphan.txt",
							{
								onOutput: () => resolve(),
							},
							BACKGROUND_CONTEXT,
						)
						.catch(reject);
				});
			}
			return {
				async close() {
					if (mode === "fail-close") throw new Error("Injected close failure");
					await writeFile(join(directory, "closed"), "closed");
				},
			};
		},
	});
	process.send("ready");
	process.on("SIGTERM", async () => {
		try {
			await daemon.close();
			process.disconnect();
		} catch {
			process.exit(2);
		}
	});
} catch (error) {
	console.error(error.message);
	process.exit(1);
}
