// Scratch-only reproducer. Exit 1 means the SIGKILL ownership blocker is present.
import { fork } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

if (process.argv[2] === "child") {
	const env = new NodeExecutionEnv({ cwd: process.argv[3] });
	await env.exec(
		"echo ready; sleep 1; printf orphan > result.txt",
		{
			onOutput: () => process.send({ ready: true }),
		},
		BACKGROUND_CONTEXT,
	);
	process.disconnect();
} else {
	const dir = await mkdtemp(join(tmpdir(), "missiond-shell-repro-"));
	const child = fork(new URL(import.meta.url), ["child", dir], {
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const exit = new Promise((resolve) => child.once("exit", resolve));
	try {
		await new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("Shell did not start")),
				5000,
			);
			child.once("message", () => {
				clearTimeout(timer);
				resolve();
			});
			child.once("error", reject);
		});
		child.kill("SIGKILL");
		await exit;
		await writeFile(join(dir, "result.txt"), "recovery");
		await new Promise((resolve) => setTimeout(resolve, 1500));
		const overlapped =
			(await readFile(join(dir, "result.txt"), "utf8")) === "orphan";
		console.log(
			overlapped
				? "BLOCKER: detached shell overwrote recovery output after owner SIGKILL"
				: "No overlapping write observed",
		);
		process.exitCode = overlapped ? 1 : 0;
	} finally {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await exit;
		// The scratch shell has finished its delayed write before removing its directory.
		await new Promise((resolve) => setTimeout(resolve, 1100));
		await rm(dir, { recursive: true, force: true });
	}
}
