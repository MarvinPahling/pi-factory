// Scratch-only proof: inherited flock survives owner SIGKILL, but unrestricted
// descendants can close inherited descriptors and escape a surviving supervisor.
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fsExt from "fs-ext";

const flock = (fd) =>
	new Promise((resolve, reject) =>
		fsExt.flock(fd, "exnb", (e) => (e ? reject(e) : resolve())),
	);
async function until(fn) {
	for (let i = 0; i < 500; i++) {
		try {
			if (await fn()) return;
		} catch {}
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("Scratch process handshake timed out");
}
const [mode, dir] = process.argv.slice(2);
if (mode === "owner") {
	const lock = await open(join(dir, "lock"), "a+");
	await flock(lock.fd);
	const supervisor = fork(new URL(import.meta.url), ["supervisor", dir], {
		stdio: ["ignore", "ignore", "inherit", lock.fd, "ipc"],
	});
	await once(supervisor, "message");
	process.send({ supervisor: supervisor.pid });
	await new Promise(() => {});
} else if (mode === "supervisor") {
	process.send("ready");
	// Parent IPC disconnects on SIGKILL; this external supervisor survives it.
	await once(process, "disconnect");
	await until(() => readFile(join(dir, "supervisor-release"), "utf8"));
	const child = spawn(
		process.execPath,
		[new URL(import.meta.url).pathname, "inherited", dir],
		{ detached: true, stdio: ["ignore", "ignore", "inherit", 3] },
	);
	child.unref();
	process.exit(0);
} else if (mode === "inherited") {
	await writeFile(join(dir, "inherited-ready"), "ready");
	await until(() => readFile(join(dir, "release"), "utf8"));
	const child = spawn(
		process.execPath,
		[new URL(import.meta.url).pathname, "escaped", dir],
		{ detached: true, stdio: "ignore" },
	);
	child.unref();
	// Unrestricted descendant deliberately drops fd3 and supervisor IPC.
	process.exit(0);
} else if (mode === "escaped") {
	await until(() => readFile(join(dir, "reacquired"), "utf8"));
	await writeFile(join(dir, "escaped"), "detached write");
} else {
	const scratch = await mkdtemp(join(tmpdir(), "missiond-supervisor-"));
	const owner = fork(new URL(import.meta.url), ["owner", scratch], {
		stdio: ["ignore", "ignore", "inherit", "ipc"],
	});
	const lock = await open(join(scratch, "lock"), "a+");
	try {
		const [info] = await once(owner, "message");
		const exited = once(owner, "exit");
		owner.kill("SIGKILL");
		await exited;
		let blocked = false;
		try {
			await flock(lock.fd);
		} catch {
			blocked = true;
		}
		if (!blocked) throw new Error("Supervisor did not retain inherited lock");
		console.log(
			"PASS: external supervisor retains same flock after owner SIGKILL",
		);
		await writeFile(join(scratch, "supervisor-release"), "release");
		await until(() => readFile(join(scratch, "inherited-ready"), "utf8"));
		await until(() => {
			try {
				process.kill(info.supervisor, 0);
				return false;
			} catch (error) {
				if (error.code === "ESRCH") return true;
				throw error;
			}
		});
		blocked = false;
		try {
			await flock(lock.fd);
		} catch {
			blocked = true;
		}
		if (!blocked)
			throw new Error("Detached inherited descendant did not retain lock");
		console.log(
			"PASS: detached descendant retaining inherited fd also retains flock after supervisor exit",
		);
		await writeFile(join(scratch, "release"), "release");
		await until(async () => {
			await flock(lock.fd);
			return true;
		});
		await writeFile(join(scratch, "reacquired"), "reacquired");
		await until(() => readFile(join(scratch, "escaped"), "utf8"));
		if ((await readFile(join(scratch, "escaped"), "utf8")) !== "detached write")
			throw new Error("Missing escaped write");
		console.log(
			"LIMITATION PROVEN: detached descendant writes after supervisor exits and execution lock is reacquired",
		);
	} finally {
		owner.kill("SIGKILL");
		await lock.close();
		await rm(scratch, { recursive: true, force: true });
	}
}
