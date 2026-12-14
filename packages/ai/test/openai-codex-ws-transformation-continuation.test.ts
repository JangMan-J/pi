import { afterEach, describe, expect, it, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	resetOpenAICodexWebSocketDebugStats,
	stream as streamOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.restoreAllMocks();
});

function mockToken(accountId = "acc_test"): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toString("base64");
	return `aaa.${payload}.bbb`;
}

describe("OpenAI Codex WebSocket continuation after input_transformations", () => {
	it("does not chain previous_response_id onto a response whose input had prefix_mismatch removals", async () => {
		const sentBodies: Array<Record<string, unknown>> = [];
		let callCount = 0;

		class MockWebSocket {
			static OPEN = 1;
			readyState = MockWebSocket.OPEN;
			private listeners = new Map<string, Set<(event: unknown) => void>>();

			constructor(_url: string) {
				queueMicrotask(() => this.dispatch("open", {}));
			}

			addEventListener(type: string, listener: (event: unknown) => void): void {
				let set = this.listeners.get(type);
				if (!set) {
					set = new Set();
					this.listeners.set(type, set);
				}
				set.add(listener);
			}

			removeEventListener(type: string, listener: (event: unknown) => void): void {
				this.listeners.get(type)?.delete(listener);
			}

			send(data: string): void {
				const parsed = JSON.parse(data) as Record<string, unknown>;
				sentBodies.push(parsed);
				const n = ++callCount;
				const events = [
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							type: "message",
							id: `msg_${n}`,
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: `reply-${n}` }],
						},
					},
					{
						type: "response.completed",
						response: {
							id: `resp_${n}`,
							status: "completed",
							output: [
								{
									type: "message",
									id: `msg_${n}`,
									role: "assistant",
									status: "completed",
									content: [{ type: "output_text", text: `reply-${n}` }],
								},
							],
							...(n === 1
								? {
										input_transformations: [
											{
												type: "reasoning",
												id: "rs_stale",
												action: "removed",
												reason: "prefix_mismatch",
											},
										],
									}
								: {}),
							usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
						},
					},
				];
				queueMicrotask(() => {
					for (const event of events) {
						this.dispatch("message", { data: JSON.stringify(event) });
					}
				});
			}

			close(): void {
				this.readyState = 3;
			}

			private dispatch(type: string, event: unknown): void {
				for (const listener of this.listeners.get(type) ?? []) listener(event);
			}
		}

		vi.stubGlobal("WebSocket", MockWebSocket);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("unexpected fetch", { status: 500 })),
		);

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-6.3-astra",
			name: "GPT 6.3 Astra",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const priorAssistant: AssistantMessage = {
			role: "assistant",
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-6.3-astra",
			stopReason: "stop",
			timestamp: 1,
			usage: {
				input: 5,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 7,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: [
				{
					type: "thinking",
					thinking: "**Check**",
					thinkingSignature: JSON.stringify({
						type: "reasoning",
						id: "rs_stale",
						summary: [],
						encrypted_content: "enc",
					}),
				},
				{ type: "text", text: "first", textSignature: JSON.stringify({ v: 1, id: "msg_0" }) },
			],
		};

		const ctx1 = normalizeContext({
			systemPrompt: "Be brief.",
			messages: [
				{ role: "user", content: "hello", timestamp: 0 },
				priorAssistant,
				{ role: "user", content: "follow up", timestamp: 2 },
			],
		});

		const res1 = await streamOpenAICodexResponses(model, ctx1, {
			apiKey: mockToken(),
			sessionId: "sess-transform",
			transport: "websocket-cached",
		}).result();

		expect(res1.diagnostics?.[0]?.type).toBe("openai_input_transformations");

		const ctx2 = normalizeContext({
			systemPrompt: "Be brief.",
			messages: [
				{ role: "user", content: "hello", timestamp: 0 },
				priorAssistant,
				{ role: "user", content: "follow up", timestamp: 2 },
				res1,
				{ role: "user", content: "third turn", timestamp: 3 },
			],
		});

		await streamOpenAICodexResponses(model, ctx2, {
			apiKey: mockToken(),
			sessionId: "sess-transform",
			transport: "websocket-cached",
		}).result();

		expect(sentBodies).toHaveLength(2);
		expect(sentBodies[1]?.previous_response_id).toBeUndefined();
	});
});
