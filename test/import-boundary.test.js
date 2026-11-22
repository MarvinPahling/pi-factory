import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

async function sources(directory) {
	const result = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) result.push(...(await sources(path)));
		else if (/\.[cm]?[jt]sx?$/.test(entry.name)) result.push(path);
	}
	return result;
}

test("only engine source imports pi-durable", async () => {
	for (const path of await sources("src")) {
		if (path.startsWith("src/engine/")) continue;
		const source = await readFile(path, "utf8");
		expect(source).not.toMatch(
			/(?:from\s*|import\s*\(?|require\s*\()\s*["']@earendil-works\/pi-durable(?:[/'"])/,
		);
	}
});
