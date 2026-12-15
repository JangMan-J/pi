import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { ExtensionContext } from "../../src/core/extensions/types.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, getToolResult } from "./harness.ts";

describe("extension batch yield, idle boundary commit, and boundary auto-compaction", () => {
	it("yields a codemode nested-call batch cleanly without error and swaps at turn_end", async () => {
		const executedSteps: string[] = [];
		let yieldArmed = false;

		const harness = await createHarness({
			initialActiveToolNames: ["step_work", "codemode"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool({
						name: "step_work",
						label: "Step Work",
						description: "Executes one numbered step",
						parameters: Type.Object({ step: Type.String() }),
						execute: async (_id, params) => {
							executedSteps.push(params.step);
							if (params.step === "one") {
								yieldArmed = true;
							}
							return { content: [{ type: "text", text: `ran:${params.step}` }], details: {} };
						},
					});
					pi.on("tool_call", (event) => {
						if (yieldArmed && event.parentToolCallId && event.toolName === "step_work") {
							const step = String((event.input as { step?: unknown }).step ?? "");
							return {
								block: true,
								yield: true,
								reason: `Yielded before step_work(${step}) for context window swap; resume from ${step} next turn.`,
							};
						}
						return undefined;
					});
					pi.on("turn_end", (event) => {
						if (!yieldArmed) return undefined;
						yieldArmed = false;
						return {
							entries: [
								{
									type: "compaction",
									summary: "Swapped synthesis window",
									firstKeptEntryId: event.messageEntryId,
								},
							],
						};
					});
				},
			],
		});

		try {
			harness.setResponses([
				fauxAssistantMessage(
					fauxToolCall("codemode", {
						code: [
							'text(await tools.step_work({ step: "one" }));',
							'text(await tools.step_work({ step: "two" }));',
							'text(await tools.step_work({ step: "three" }));',
						].join("\n"),
					}),
				),
				(context) => {
					const summaryPresent = context.messages.some((m) =>
						getMessageText(m).includes("Swapped synthesis window"),
					);
					return fauxAssistantMessage(summaryPresent ? "resumed-after-swap" : "missing-swap");
				},
			]);

			await harness.session.prompt("run steps");

			expect(executedSteps).toEqual(["one"]);
			const codemodeResult = getToolResult(harness, "codemode");
			expect(codemodeResult.isError).toBe(false);
			const resultText = getMessageText(codemodeResult);
			expect(resultText).toContain("ran:one");
			expect(resultText).toContain("resume from two next turn");
			expect(getMessageText(harness.session.messages.at(-1))).toBe("resumed-after-swap");
		} finally {
			harness.cleanup();
		}
	});

	it("commits a ready compaction draft safely via ctx.commitIdleBoundary while idle", async () => {
		let capturedCtx: ExtensionContext | undefined;

		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", (_event, ctx) => {
						capturedCtx = ctx;
					});
				},
			],
		});

		try {
			harness.setResponses([
				fauxAssistantMessage("first reply"),
				(context) => {
					const hasIdleCompaction = context.messages.some((m) =>
						getMessageText(m).includes("Idle synthesis adopted"),
					);
					return fauxAssistantMessage(hasIdleCompaction ? "saw-idle-swap" : "no-idle-swap");
				},
			]);

			await harness.session.prompt("hello");
			expect(capturedCtx).toBeDefined();
			const committed = capturedCtx!.commitIdleBoundary?.([
				{
					type: "compaction",
					summary: "Idle synthesis adopted",
					firstKeptEntryId: null,
				},
			]);
			expect(committed).toBe(true);
			expect(harness.eventsOfType("entry_appended").some((e) => e.entry.type === "compaction")).toBe(true);

			await harness.session.prompt("next prompt");
			expect(getMessageText(harness.session.messages.at(-1))).toBe("saw-idle-swap");
		} finally {
			harness.cleanup();
		}
	});

	it("triggers visible normal Pi threshold compaction mid-run when turn_end returns compact: true", async () => {
		let requestCompact = true;
		let compactEvents = 0;

		const pingTool = {
			name: "ping",
			label: "Ping",
			description: "Returns pong",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "pong" }], details: {} }),
		};

		const harness = await createHarness({
			tools: [pingTool],
			initialActiveToolNames: ["ping"],
			settings: { compaction: { enabled: true, keepRecentTokens: 100, reserveTokens: 100 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_compact", () => {
						compactEvents++;
					});
					pi.on("turn_end", () => {
						if (!requestCompact) return undefined;
						requestCompact = false;
						return { compact: true };
					});
				},
			],
		});

		try {
			const filler = "word ".repeat(600);
			harness.setResponses([
				fauxAssistantMessage(filler),
				fauxAssistantMessage(fauxToolCall("ping", {})),
				fauxAssistantMessage("Normal Pi compaction summary"),
				(context) => {
					const sawSummary = context.messages.some((m) =>
						getMessageText(m).includes("Normal Pi compaction summary"),
					);
					return fauxAssistantMessage(sawSummary ? "continued-after-pi-compact" : "did-not-compact");
				},
			]);

			requestCompact = false;
			await harness.session.prompt(`seed history ${filler}`);
			requestCompact = true;
			await harness.session.prompt("run tool and trigger hard-cap pi compaction");

			expect(compactEvents).toBe(1);
			expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
			expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
			expect(getMessageText(harness.session.messages.at(-1))).toBe("continued-after-pi-compact");
		} finally {
			harness.cleanup();
		}
	});
});
