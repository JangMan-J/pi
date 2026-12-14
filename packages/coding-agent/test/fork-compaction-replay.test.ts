import type { AssistantMessage, ThinkingContent } from "@earendil-works/pi-ai";
import { completeSimple, getModel } from "@earendil-works/pi-ai/compat";
import { expect, it } from "vitest";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

it.each([getModel("openai", "gpt-6.2-sol"), getModel("anthropic", "claude-sonnet-4-6")])(
	"replays retained tools but only new thinking after compaction on $provider",
	async (model) => {
		const session = SessionManager.inMemory();
		session.appendMessage(userMsg("Old context"));
		const first = session.appendMessage(userMsg("Inspect the file"));
		const thinking = (id: string): ThinkingContent => ({
			type: "thinking",
			thinking: "summary",
			thinkingSignature:
				model.provider === "openai"
					? JSON.stringify({ type: "reasoning", id, summary: [], encrypted_content: id })
					: id,
		});
		const reply = { ...assistantMsg(""), provider: model.provider, api: model.api, model: model.id };
		const call = { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } } as const;
		const retained: AssistantMessage = {
			...reply,
			stopReason: "toolUse",
			content: [thinking("rs_old"), { type: "text", text: "Checking." }, call],
		};
		const retainedId = session.appendMessage(retained);
		const preview = "Preview: ref:0123456789ab";
		session.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: preview }],
			isError: false,
			timestamp: 1,
		});
		session.appendCompaction("Earlier discussion", first, 1000);
		session.appendMessage({ ...reply, content: [thinking("rs_new"), { type: "text", text: "Done." }] });
		session.appendMessage(userMsg("Continue"));

		const messages = convertToLlm(session.buildSessionContext().messages);
		let wire: unknown;
		await completeSimple(
			model,
			{ messages },
			{
				apiKey: "test",
				reasoning: "high",
				onPayload(payload) {
					wire = payload;
					throw new Error("Captured before sending");
				},
			},
		);
		if (model.provider === "openai") {
			expect(wire).toMatchObject({
				input: [
					{ role: "user" },
					{ role: "user" },
					{ role: "assistant" },
					{ type: "function_call", call_id: call.id },
					{ type: "function_call_output", call_id: call.id, output: preview },
					{ type: "reasoning", id: "rs_new" },
					{ role: "assistant" },
					{ role: "user" },
				],
			});
		} else {
			expect(wire).toMatchObject({
				messages: [
					{ role: "user" },
					{ role: "user" },
					{ role: "assistant", content: [{ text: "Checking." }, { type: "tool_use", id: call.id }] },
					{ role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: preview }] },
					{ role: "assistant", content: [{ type: "thinking", signature: "rs_new" }, { text: "Done." }] },
					{ role: "user" },
				],
			});
		}
		expect(messages[2]).toEqual({ ...retained, content: retained.content.slice(1) });
		expect(session.getEntry(retainedId)).toMatchObject({
			message: { content: [thinking("rs_old"), expect.anything(), call] },
		});
	},
);

it("drops a thinking-only reply when a later compaction retains it, without changing the old branch", () => {
	const session = SessionManager.inMemory();
	const first = session.appendMessage(userMsg("Start"));
	session.appendCompaction("First", first, 1000);
	const reply: AssistantMessage = {
		...assistantMsg(""),
		content: [{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque" }],
	};
	const id = session.appendMessage(reply);
	expect(session.buildSessionContext().messages.at(-1)).toEqual(reply);
	session.appendCompaction("Second", first, 2000);
	const projection = session.buildSessionProjection();
	expect(projection.messages.map((message) => message.role)).toEqual(["compactionSummary", "user"]);
	expect(projection.entries.find((entry) => entry.sourceEntry.id === id)?.messages).toEqual([]);
	session.branch(id);
	expect(session.buildSessionContext().messages.at(-1)).toEqual(reply);
});
