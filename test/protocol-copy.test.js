import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

// The extention submodule carries a copy of the socket protocol below a
// three-line header. This repository is the source of truth.
const copy = "extention/src/protocol.ts";

test.skipIf(!existsSync(copy))(
	"extention protocol copy matches src/protocol",
	async () => {
		const source = await readFile("src/protocol/index.ts", "utf8");
		const copied = (await readFile(copy, "utf8"))
			.split("\n")
			.slice(3)
			.join("\n");
		expect(copied).toBe(source);
	},
);
