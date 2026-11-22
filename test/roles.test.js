import { expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";

test("owned parallel inspection workers park and are searchable", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const { MemoryStorage } = await import("@earendil-works/pi-durable");
	const storage = new MemoryStorage();
	// Exercise the production extension with a real harness, without git or providers.
	const { Harness, createRegistry } = await import(
		"@earendil-works/pi-durable"
	);
	const { BACKGROUND_CONTEXT: ctx } = await import(
		"@earendil-works/chord/context"
	);
	const { RoleTools } = await import("../src/engine/roles.ts");
	const { CodingTools } = await import("@earendil-works/pi-durable/tools");
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(RoleTools);
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("delegate_roles", {
				role: "worker",
				readOnly: true,
				briefs: ["Inspect A", "Inspect B"],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("A findings"),
		fauxAssistantMessage("B findings"),
		fauxAssistantMessage(
			fauxToolCall("search_history", { query: "findings" }),
			{ stopReason: "toolUse" },
		),
		(context) => {
			const result = context.messages.findLast(
				(m) => m.role === "toolResult" && m.toolName === "search_history",
			);
			expect(JSON.stringify(result)).toContain("A findings");
			expect(JSON.stringify(result)).toContain("B findings");
			return fauxAssistantMessage("Reviewed findings");
		},
	]);
	const h = await Harness.open(storage, { models, registry }, ctx);
	try {
		const c = await h.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: { provider: "faux", modelId: "faux-1" },
					tools: RoleTools.tools,
				},
			},
			ctx,
		);
		const result = await (
			await c.submit({ type: "input", content: "Inspect" }, ctx)
		).wait(ctx);
		expect(result.status).toBe("done");
		const page = await h.commit((tx) => tx.scanConversations({}, 100), ctx);
		expect(page.items).toHaveLength(3);
		expect(page.items.filter((x) => x.owner)).toHaveLength(2);
	} finally {
		await h.close(ctx);
	}
});

for (const outcome of ["abort", "failure"]) {
	test(`delegation lock can be reacquired after child ${outcome}`, async () => {
		const { Harness, MemoryStorage, createRegistry } = await import(
			"@earendil-works/pi-durable"
		);
		const { BACKGROUND_CONTEXT: ctx } = await import(
			"@earendil-works/chord/context"
		);
		const { RoleTools, RolesDoc } = await import("../src/engine/roles.ts");
		const { CodingTools } = await import("@earendil-works/pi-durable/tools");
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(RoleTools);
		let entered;
		const started = new Promise((r) => (entered = r));
		const delegate = () =>
			fauxAssistantMessage(
				fauxToolCall("delegate_roles", {
					role: "worker",
					readOnly: true,
					briefs: ["Inspect"],
				}),
				{ stopReason: "toolUse" },
			);
		faux.setResponses([
			delegate(),
			outcome === "abort"
				? async (_context, options) => {
						entered();
						await new Promise((_, reject) =>
							options.signal.addEventListener(
								"abort",
								() => reject(new Error("aborted")),
								{ once: true },
							),
						);
					}
				: fauxAssistantMessage("failure", {
						stopReason: "error",
						errorMessage: "test failure",
					}),
			fauxAssistantMessage("Handled failure"),
		]);
		const h = await Harness.open(
			new MemoryStorage(),
			{ models, registry, settings: { retry: { maxAttempts: 1 } } },
			ctx,
		);
		try {
			const c = await h.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "faux", modelId: "faux-1" },
						tools: RoleTools.tools,
					},
				},
				ctx,
			);
			const first = await c.submit({ type: "input", content: "First" }, ctx);
			if (outcome === "abort") {
				await started;
				await c.abort(ctx);
			} else expect((await first.wait(ctx)).status).toBe("done");
			faux.setResponses([
				delegate(),
				fauxAssistantMessage("Inspection successful"),
				fauxAssistantMessage("Complete"),
			]);
			expect(
				(
					await (
						await c.submit({ type: "input", content: "Second" }, ctx)
					).wait(ctx)
				).status,
			).toBe("done");
			const state = await h.commit(
				async (tx) => JSON.parse(JSON.stringify(await tx.doc(RolesDoc, c.id))),
				ctx,
			);
			expect(state.children).toHaveLength(2);
			expect(state.active).toBeNull();
		} finally {
			await h.close(ctx);
		}
	});
}

test("design role routing and reviewer availability use one explicit seam", async () => {
	const { selectRoleModels, selectReviewerModel } = await import(
		"../src/engine/roles.ts"
	);
	const models = createModels();
	models.setProvider(
		fauxProvider({
			provider: "openai-codex",
			models: [{ id: "gpt-6.1-sol" }, { id: "gpt-6-luna" }],
		}).provider,
	);
	models.setProvider(
		fauxProvider({ provider: "anthropic", models: [{ id: "claude-opus-5-5" }] })
			.provider,
	);
	const selected = await selectRoleModels(models);
	expect(selected.orchestrator.modelId).toBe("gpt-6.1-sol");
	expect(selected.planner).toEqual(selected.orchestrator);
	expect(selected.worker.modelId).toBe("gpt-6-luna");
	expect(selected.reviewer.provider).toBe("anthropic");
	expect((await selectReviewerModel(models, async () => false)).provider).toBe(
		"openai-codex",
	);
	expect((await selectReviewerModel(models, async () => true)).provider).toBe(
		"anthropic",
	);
	expect(
		(await selectRoleModels(models, undefined, selected.worker)).reviewer,
	).toEqual(selected.worker);
});

test("overlapping writer batches cannot create simultaneous same-worktree writers", async () => {
	const { Harness, MemoryStorage, createRegistry } = await import(
		"@earendil-works/pi-durable"
	);
	const { CodingTools } = await import("@earendil-works/pi-durable/tools");
	const { BACKGROUND_CONTEXT: ctx } = await import(
		"@earendil-works/chord/context"
	);
	const { RoleTools, RolesDoc } = await import("../src/engine/roles.ts");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(RoleTools);
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("delegate_roles", {
					role: "worker",
					readOnly: false,
					briefs: ["Write A"],
				}),
				fauxToolCall("delegate_roles", {
					role: "worker",
					readOnly: false,
					briefs: ["Write B"],
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Writer completed"),
		(context) => {
			expect(JSON.stringify(context)).toContain(
				"Another delegation batch is active",
			);
			return fauxAssistantMessage("Serialized");
		},
	]);
	const h = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	try {
		const c = await h.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: { provider: "faux", modelId: "faux-1" },
					tools: RoleTools.tools,
				},
			},
			ctx,
		);
		expect(
			(
				await (
					await c.submit({ type: "input", content: "Two writers" }, ctx)
				).wait(ctx)
			).status,
		).toBe("done");
		expect(
			await h.commit(
				async (tx) => (await tx.doc(RolesDoc, c.id)).children.length,
				ctx,
			),
		).toBe(1);
	} finally {
		await h.close(ctx);
	}
});

test("history search retains evidence after compaction", async () => {
	const { Harness, MemoryStorage, createRegistry } = await import(
		"@earendil-works/pi-durable"
	);
	const { BACKGROUND_CONTEXT: ctx } = await import(
		"@earendil-works/chord/context"
	);
	const { RoleTools } = await import("../src/engine/roles.ts");
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(RoleTools);
	const h = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	try {
		const c = await h.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					model: { provider: "faux", modelId: "faux-1" },
					tools: RoleTools.tools,
					compaction: { keepRecentTokens: 1 },
				},
			},
			ctx,
		);
		faux.setResponses([
			fauxAssistantMessage("Evidence: retained-unique-history-marker"),
			fauxAssistantMessage("Recent reply"),
		]);
		await (
			await c.submit(
				{ type: "input", content: "Old details. ".repeat(500) },
				ctx,
			)
		).wait(ctx);
		await (await c.submit({ type: "input", content: "Recent turn" }, ctx)).wait(
			ctx,
		);
		faux.setResponses([
			fauxAssistantMessage("Summary without the evidence marker."),
		]);
		const task = await c.compact("Summarize", ctx);
		const completed = await h.waitForTask(task, ctx);
		expect(completed.state.outcome.status).toBe("completed");
		const placed = await h.submission(
			completed.state.outcome.result.submissionId,
			ctx,
		);
		expect((await placed.wait(ctx)).status).toBe("done");
		faux.setResponses([
			fauxAssistantMessage(
				fauxToolCall("search_history", {
					query: "retained-unique-history-marker",
				}),
				{ stopReason: "toolUse" },
			),
			(context) => {
				expect(
					JSON.stringify(
						context.messages.findLast((m) => m.role === "toolResult"),
					),
				).toContain("Evidence: retained-unique-history-marker");
				return fauxAssistantMessage("Located original evidence");
			},
		]);
		expect(
			(
				await (
					await c.submit({ type: "input", content: "Search history" }, ctx)
				).wait(ctx)
			).status,
		).toBe("done");
	} finally {
		await h.close(ctx);
	}
});
