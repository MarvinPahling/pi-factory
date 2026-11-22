import { expect, test } from "bun:test";
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function launch(mode, path, topology) {
	const child = fork(
		new URL("./fixtures/roles-crash.mjs", import.meta.url),
		[mode, path, topology],
		{ execPath: "node", stdio: ["ignore", "pipe", "pipe", "ipc"] },
	);
	const messages = [];
	let output = "";
	child.on("message", (m) => messages.push(m));
	child.stderr.on("data", (v) => (output += v));
	const exited = new Promise((resolve) =>
		child.once("exit", (code, signal) => resolve({ code, signal })),
	);
	return { child, messages, exited, output: () => output };
}
async function wait(run, check) {
	for (let i = 0; i < 1000; i++) {
		const found = check(run.messages);
		if (found) return found;
		if (run.child.exitCode !== null) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(run.output() || "Timed out");
}
for (const topology of ["worker", "reviewer"])
	test(`Node SIGKILL resumes owned ${topology} children without duplicates or stale lock`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "missiond-roles-"));
		const runs = [];
		try {
			const path = join(dir, "state.sqlite");
			const first = launch("first", path, topology);
			runs.push(first);
			await wait(
				first,
				(ms) =>
					ms.filter((m) => m.type === "child").length ===
					(topology === "reviewer" ? 1 : 2),
			);
			first.child.send("inspect");
			const before = (
				await wait(first, (ms) => ms.find((m) => m.type === "state"))
			).state;
			expect(before.children).toHaveLength(topology === "reviewer" ? 1 : 2);
			expect(before.active).toBeNumber();
			for (const message of first.messages.filter((m) => m.type === "child")) {
				expect(
					message.context.messages
						.filter((m) => m.role === "system")
						.flatMap((m) => m.toolsAdded ?? [])
						.map((t) => t.name),
				).toEqual(["read"]);
				expect(
					message.context.messages.filter((m) => m.role === "user"),
				).toHaveLength(1);
			}
			first.child.kill("SIGKILL");
			expect((await first.exited).signal).toBe("SIGKILL");
			const next = launch("reopen", path, topology);
			runs.push(next);
			const done = await wait(next, (ms) => ms.find((m) => m.type === "done"));
			if (topology === "reviewer") {
				expect(
					first.messages.filter((m) => m.type === "eligibility"),
				).toHaveLength(1);
				expect(
					next.messages.filter((m) => m.type === "eligibility"),
				).toHaveLength(0);
			}
			expect(done.result.status).toBe("done");
			expect(done.state.children).toEqual(before.children);
			expect(done.state.active).toBeNull();
			expect(done.conversations).toHaveLength(topology === "reviewer" ? 2 : 3);
			expect((await next.exited).code).toBe(0);
		} finally {
			for (const r of runs) {
				if (r.child.exitCode === null && r.child.signalCode === null)
					r.child.kill("SIGKILL");
				await r.exited;
			}
			await rm(dir, { recursive: true, force: true });
		}
	}, 15000);
