import { createModels } from "@earendil-works/pi-ai/models";
import { openEngine } from "../../src/engine/index.ts";

const engine = await openEngine({
	storage: { kind: "sqlite", path: process.argv[2] },
	models: createModels(),
});
await engine.telegram.setOffset(91);
await engine.telegram.reserveSend("crash-send");
process.kill(process.pid, "SIGKILL");
