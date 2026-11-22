import { FileAuthStorageBackend } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";

const pi = new FileAuthStorageBackend(process.argv[2]);
try {
	pi.withLock((current) => ({
		result: null,
		next: JSON.stringify({
			...JSON.parse(current ?? "{}"),
			pi: { type: "api_key", key: "fixture" },
		}),
	}));
	console.log("acquired");
} catch (error) {
	if (error.code !== "ELOCKED") throw error;
	console.log("locked");
}
