import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";

test("supported Pi 1.6.0 Node loader loads extension and registers real APIs", () => {
	const output = execFileSync("node", ["test/fixtures/pi-loader.mjs"], {
		encoding: "utf8",
	});
	expect(output).toContain("Pi extension loaded and cleaned up");
}, 20000);
