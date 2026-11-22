// Scratch-only regression: real background writer, fail-closed FIFO and clean restart.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openDaemon } from "../src/daemon/server.ts";
import { openEngine } from "../src/engine/index.ts";

const mode = process.argv[2];
assert.ok(["clean-reopen", "same-daemon"].includes(mode));
const directory = await mkdtemp(join(tmpdir(), "md-clean-writer-"));
const repo = join(directory, "repo");
const release = join(directory, "release");
const result = join(directory, "result");
const finished = join(directory, "finished");
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
async function untilFile(path, expected) {
	for (let i = 0; i < 300; i++) {
		if ((await readFile(path, "utf8").catch(() => "")) === expected) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for ${path}`);
}
let daemon, engine;
let writerStarted = false;
let laterRan = false;
try {
	execFileSync("git", ["init", repo]);
	execFileSync("git", [
		"-C",
		repo,
		"-c",
		"user.name=test",
		"-c",
		"user.email=test@test",
		"commit",
		"--allow-empty",
		"-m",
		"base",
	]);
	const faux = fauxProvider(),
		models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("delegate_roles", {
				role: "worker",
				readOnly: false,
				briefs: ["Launch background writer"],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("bash", {
				command: `(for i in $(seq 1 200); do if test -e ${quote(release)}; then printf late > ${quote(result)}; break; fi; sleep 0.05; done; printf done > ${quote(finished)}) >/dev/null 2>&1 &`,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Worker finished"),
		fauxAssistantMessage("First mission finished"),
		async () => {
			laterRan = true;
			await writeFile(result, "later mission");
			return fauxAssistantMessage("Later mission after inspection");
		},
	]);
	const options = {
		directory: join(directory, "daemon"),
		open: async (path, beforeRun) => {
			engine = await openEngine({
				models,
				storage: { kind: "sqlite", path },
				missions: { worktreeRoot: join(directory, "trees"), beforeRun },
			});
			return engine;
		},
	};
	daemon = await openDaemon(options);
	const input = {
		repo,
		prompt: "Run",
		model: { provider: "faux", modelId: "faux-1" },
	};
	const first = await engine.missions.start({ ...input, requestId: "first" });
	const second = await engine.missions.start({ ...input, requestId: "second" });
	assert.equal((await engine.missions.wait(first)).phase, "done");
	writerStarted = true;
	for (let i = 0; i < 200; i++) {
		const queued = (await engine.missions.list()).find(
			(item) => item.id === second,
		);
		if (queued.report.includes("--acknowledge-execution-safety")) break;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const queued = (await engine.missions.list()).find(
		(item) => item.id === second,
	);
	assert.equal(queued.phase, "queued");
	assert.match(queued.report, /--acknowledge-execution-safety/);
	assert.equal(laterRan, false);
	await writeFile(result, "closed or later mission would overlap");
	if (mode === "clean-reopen") {
		await daemon.close();
		daemon = undefined;
		assert.equal(
			await readFile(join(options.directory, "daemon.lock"), "utf8"),
			"execution-uncertain\n",
		);
		await assert.rejects(
			openDaemon(options),
			/Execution safety inspection required/,
		);
	}
	// No descriptor escape: a normal shell background writer survives completion/clean close.
	await writeFile(release, "release");
	await untilFile(result, "late");
	await untilFile(finished, "done");
	assert.equal(laterRan, false);
	await daemon?.close();
	daemon = undefined;
	await assert.rejects(
		openDaemon(options),
		/Execution safety inspection required/,
	);
	// Operator inspection is modeled only after the old real writer has finished.
	daemon = await openDaemon({ ...options, acknowledgeUncleanShutdown: true });
	assert.equal((await engine.missions.wait(second)).phase, "done");
	assert.equal(laterRan, true);
	assert.equal(await readFile(result, "utf8"), "later mission");
	await daemon.close();
	daemon = undefined;
	await assert.rejects(
		openDaemon(options),
		/Execution safety inspection required/,
	);
	console.log(
		`PASS: ${mode}: real background writer cannot overlap later mission without inspection`,
	);
} finally {
	await daemon?.close();
	await writeFile(release, "release");
	if (writerStarted) await untilFile(finished, "done");
	await rm(directory, { recursive: true, force: true });
}
