import { homedir } from "node:os";
import { join } from "node:path";
import { openDaemon, RecoveryRequiredError } from "./server.ts";

process.umask(0o077);
try {
	const args = process.argv.slice(2);
	if (
		args.length > 1 ||
		(args.length === 1 &&
			args[0] !== "--recover-after-unclean-shutdown" &&
			args[0] !== "--acknowledge-execution-safety")
	)
		throw new Error("Invalid daemon argument");
	const daemon = await openDaemon({
		directory: process.env.MISSIOND_DATA_DIR ?? join(homedir(), ".missiond"),
		acknowledgeUncleanShutdown: args.length === 1,
	});
	let stopping = false;
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		try {
			await daemon.close();
		} catch {
			process.exitCode = 1;
		}
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
	console.log(`missiond listening: ${daemon.socketPath}`);
} catch (error) {
	console.error(
		error instanceof RecoveryRequiredError
			? error.message
			: "missiond could not start; check private data directory, singleton lock, socket and configuration",
	);
	process.exitCode = 1;
}
