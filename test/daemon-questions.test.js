import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("daemon exposes mission questions and answer operation on its UUID socket", async () => {
	const directory = await mkdtemp(join(tmpdir(), "missiond-question-socket-"));
	try {
		execFileSync("node", ["test/fixtures/daemon-questions.mjs", directory], {
			encoding: "utf8",
			stdio: "pipe",
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
