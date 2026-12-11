import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	antigravityUserAgent,
	fetchAvailableRuntimeModel,
	resolveAntigravityClientVersion,
} from "../src/api/antigravity/client.ts";
import { buildAntigravityCatalog } from "../src/api/antigravity/grouping.ts";
import { ANTIGRAVITY_MODELS, ANTIGRAVITY_ROUTING } from "../src/api/antigravity/models.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels, isModelType } from "../src/models.ts";
import { InMemoryModelsStore } from "../src/models-store.ts";
import { type AntigravityModel, antigravityProvider } from "../src/providers/antigravity.ts";
import type { ThinkingLevel } from "../src/types.ts";

async function setup(project: string, modelsStore = new InMemoryModelsStore()) {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("antigravity", async () => ({
		type: "oauth",
		access: "fake-token",
		refresh: "fake-refresh",
		expires: Date.now() + 3600000,
		projectId: project,
	}));
	const models = createModels({ credentials, modelsStore });
	models.setProvider(antigravityProvider());
	return { models, modelsStore };
}
async function sentModel(models: ReturnType<typeof createModels>, id: string, reasoning?: ThinkingLevel) {
	let payload: { model: string; request: { labels: { model_enum: string } } } | undefined;
	const result = await models.completeSimple(
		models.getModel("antigravity", id)!,
		{ messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
		{
			reasoning,
			fetch: async (_url, init) => {
				payload = JSON.parse(String(init?.body));
				return new Response(
					'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
				);
			},
		},
	);
	expect(result.stopReason).toBe("stop");
	expect(result.responseModel).toBe(payload!.model === id ? undefined : payload!.model);
	return payload!;
}

const refreshEnvNames = [
	"ANTIGRAVITY_CATALOG_REFRESH_INTERVAL_MS",
	"ANTIGRAVITY_REFRESH_INTERVAL_MS",
	"NOAGY_CATALOG_REFRESH_INTERVAL_MS",
	"NOAGY_REFRESH_INTERVAL_MS",
];
// Separate from refreshEnvNames, which it.each below treats as interval names.
// These are set in real shells by update-client-versions; without stubbing,
// getProviderEnvValue falls back to process.env and leaks them into tests
// that pass a partial env object.
const clientEnvNames = [
	"ANTIGRAVITY_CLIENT_VERSION",
	"NOAGY_CLIENT_VERSION",
	"ANTIGRAVITY_USER_AGENT",
	"NOAGY_USER_AGENT",
];
beforeEach(() => {
	for (const name of [...refreshEnvNames, ...clientEnvNames]) vi.stubEnv(name, undefined);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("Antigravity native catalog", () => {
	it("groups variants with family-specific capabilities and routes each effort", async () => {
		const { models, modelsStore } = await setup("project-a");
		const fetch = vi.fn(async () =>
			Response.json({
				models: {
					"gemini-9-pro-low": { displayName: "Gemini 9 Pro (Low)", model: "ENUM_LOW" },
					"gemini-9-pro-high": { displayName: "Gemini 9 Pro (High)", model: "ENUM_HIGH" },
					"claude-sonnet-9-thinking": { displayName: "Claude Sonnet 9 (Thinking)", supportsImages: false },
					"gemini-internal": { isInternal: true },
					"gemini-9-image": {},
				},
			}),
		);
		vi.stubGlobal("fetch", fetch);
		expect((await models.refresh({ allowNetwork: true })).errors.size).toBe(0);
		const pro = models.getModel("antigravity", "gemini-9-pro")!;
		// Synthesized families copy the static baseline template; the baseline models themselves are
		// retired here because this catalog does not list them.
		const template = (id: string) => ANTIGRAVITY_MODELS.find((model) => model.id === id)!;
		expect(pro).toMatchObject({
			cost: template("gemini-4-carbon").cost,
			contextWindow: template("gemini-4-carbon").contextWindow,
			thinkingLevelMap: { low: "low", high: "high", medium: null },
		});
		expect(models.getModel("antigravity", "gemini-9-pro-low")).toBeUndefined();
		expect(models.getModel("antigravity", "gemini-internal")).toBeUndefined();
		expect(models.getModel("antigravity", "gemini-9-image")).toBeUndefined();
		expect(models.getModel("antigravity", "claude-sonnet-9")).toMatchObject({
			cost: template("claude-sonnet-5-5").cost,
			input: ["text"],
		});
		expect(await sentModel(models, pro.id, "low")).toMatchObject({
			model: "gemini-9-pro-low",
			request: { labels: { model_enum: "ENUM_LOW" } },
		});
		expect(await sentModel(models, pro.id, "high")).toMatchObject({
			model: "gemini-9-pro-high",
			request: { labels: { model_enum: "ENUM_HIGH" } },
		});
		expect((await sentModel(models, pro.id)).model).toBe("gemini-9-pro-low");
		const calls = fetch.mock.calls.length;
		await models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(calls);

		const restored = await setup("project-a", modelsStore);
		await restored.models.refresh({ allowNetwork: false });
		expect(restored.models.getModel("antigravity", pro.id)).toMatchObject(pro);
		expect((await sentModel(restored.models, pro.id, "high")).model).toBe("gemini-9-pro-high");
	});

	// Upstream pi-antigravity #43: empty discovery must not replace last-known-good state.
	it.each(["empty", "failed"])(
		"preserves discovered chat/image models, routing, and freshness after %s discovery",
		async (failure) => {
			const { models, modelsStore } = await setup("project-a");
			vi.stubGlobal("fetch", async () =>
				Response.json({
					models: {
						"gemini-9-pro-low": { model: "ENUM_LOW" },
						"gemini-9-image": { supportsImages: true },
					},
				}),
			);
			await models.refresh({ allowNetwork: true });
			const stored = await modelsStore.read("antigravity");
			const previousChat = models.getModel("antigravity", "gemini-9-pro");
			const previousImage = models.getModelOfType("image", "antigravity", "gemini-9-image");
			vi.stubGlobal("fetch", async () =>
				failure === "empty" ? Response.json({ models: {} }) : new Response("unavailable", { status: 503 }),
			);
			const refreshed = await models.refresh({ allowNetwork: true, force: true });
			expect(refreshed.errors.size).toBe(failure === "empty" ? 0 : 1);
			expect(models.getModel("antigravity", "gemini-9-pro")).toEqual(previousChat);
			expect(models.getModelOfType("image", "antigravity", "gemini-9-image")).toEqual(previousImage);
			expect(await modelsStore.read("antigravity")).toEqual(stored);
			const restored = await setup("project-a", modelsStore);
			await restored.models.refresh({ allowNetwork: false });
			expect(restored.models.getModel("antigravity", "gemini-9-pro")).toEqual(previousChat);
			expect((await sentModel(restored.models, "gemini-9-pro", "low")).request.labels.model_enum).toBe("ENUM_LOW");
		},
	);

	// Upstream pi-antigravity #37: both interval spellings, including NOAGY aliases, allow zero.
	it.each(refreshEnvNames)("honors %s=0 instead of the four-hour default", async (name) => {
		vi.stubEnv(name, "0");
		const { models } = await setup("project-a");
		const fetch = vi.fn(async () => Response.json({ models: { "gemini-9-pro-low": {} } }));
		vi.stubGlobal("fetch", fetch);
		await models.refresh({ allowNetwork: true });
		const initialCalls = fetch.mock.calls.length;
		await models.refresh({ allowNetwork: true });
		expect(fetch.mock.calls.length).toBe(initialCalls * 2);
	});

	it("uses the configured positive interval, with the catalog-specific setting taking precedence", async () => {
		vi.stubEnv("ANTIGRAVITY_CATALOG_REFRESH_INTERVAL_MS", "100");
		vi.stubEnv("ANTIGRAVITY_REFRESH_INTERVAL_MS", "0");
		const { models } = await setup("project-a");
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		const fetch = vi.fn(async () => Response.json({ models: { "gemini-9-pro-low": {} } }));
		vi.stubGlobal("fetch", fetch);
		await models.refresh({ allowNetwork: true });
		const initialCalls = fetch.mock.calls.length;
		clock.mockReturnValue(now + 99);
		await models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(initialCalls);
		clock.mockReturnValue(now + 100);
		await models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(initialCalls * 2);
	});

	it.each(["invalid", "-1"])("uses the default interval for %s and lets force bypass it", async (interval) => {
		vi.stubEnv("ANTIGRAVITY_CATALOG_REFRESH_INTERVAL_MS", interval);
		const { models } = await setup("project-a");
		const fetch = vi.fn(async () => Response.json({ models: { "gemini-9-pro-low": {} } }));
		vi.stubGlobal("fetch", fetch);
		await models.refresh({ allowNetwork: true });
		const initialCalls = fetch.mock.calls.length;
		await models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(initialCalls);
		await models.refresh({ allowNetwork: true, force: true });
		expect(fetch).toHaveBeenCalledTimes(initialCalls * 2);
	});

	it("refreshes a fresh catalog persisted by another account or an older build", async () => {
		const { models, modelsStore } = await setup("project-a");
		const fetch = vi.fn(async () => Response.json({ models: { "gemini-9-pro-low": {} } }));
		vi.stubGlobal("fetch", fetch);
		await models.refresh({ allowNetwork: true });
		const stored = (await modelsStore.read("antigravity"))!;
		expect(stored.etag).toMatch(/^antigravity-catalog:[0-9a-f]{64}$/);
		const calls = fetch.mock.calls.length;

		// Same account, fresh window: no refetch.
		await models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(calls);

		// Same store, different project: the window does not apply.
		const other = await setup("project-b", modelsStore);
		await other.models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(calls * 2);

		// A store written before source keys existed is refreshed once, then keyed.
		await modelsStore.write("antigravity", { models: stored.models, checkedAt: Date.now() });
		const legacy = await setup("project-a", modelsStore);
		await legacy.models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(calls * 3);
		expect((await modelsStore.read("antigravity"))!.etag).toBe(stored.etag);

		// Offline restore never consults the key.
		await modelsStore.write("antigravity", { models: stored.models, checkedAt: Date.now() });
		const offline = await setup("project-c", modelsStore);
		await offline.models.refresh({ allowNetwork: false });
		expect(offline.models.getModel("antigravity", "gemini-9-pro")).toBeDefined();
		expect(fetch).toHaveBeenCalledTimes(calls * 3);
	});

	it("does not treat a future cache timestamp as fresh after clock rollback", async () => {
		const { models, modelsStore } = await setup("project-a");
		const fetch = vi.fn(async () => Response.json({ models: { "gemini-9-pro-low": {} } }));
		vi.stubGlobal("fetch", fetch);
		await models.refresh({ allowNetwork: true });
		const stored = (await modelsStore.read("antigravity"))!;
		await modelsStore.write("antigravity", { ...stored, checkedAt: Date.now() + 60_000 });
		const initialCalls = fetch.mock.calls.length;
		await models.refresh({ allowNetwork: true });
		expect(fetch).toHaveBeenCalledTimes(initialCalls * 2);
	});

	it("keeps discovery and routing local to each provider instance", async () => {
		const a = await setup("a");
		const b = await setup("b");
		vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { project: string };
			return Response.json({
				models:
					body.project === "a" ? { "gemini-9-pro-high": {} } : { "gemini-9-pulsar": { supportsThinking: false } },
			});
		});
		await a.models.refresh({ allowNetwork: true });
		await b.models.refresh({ allowNetwork: true });
		expect((await sentModel(a.models, "gemini-9-pro", "high")).model).toBe("gemini-9-pro-high");
		expect((await sentModel(b.models, "gemini-9-pulsar")).model).toBe("gemini-9-pulsar");
		expect(b.models.getModel("antigravity", "gemini-9-pulsar")!.reasoning).toBe(false);
		expect((antigravityProvider().getModels()[0] as AntigravityModel).antigravityRouting).toBeUndefined();
	});

	it("requests the catalog as a current Antigravity client (server gates new models on client version)", async () => {
		const { models } = await setup("project-a");
		let userAgent = "";
		vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
			userAgent = new Headers(init?.headers).get("user-agent") ?? "";
			return Response.json({ models: { "gemini-9-pro-low": {} } });
		});
		await models.refresh({ allowNetwork: true });
		const version = userAgent.match(/^antigravity\/cli\/(\d+)\.(\d+)\.(\d+)/);
		expect(version, userAgent).not.toBeNull();
		const [major, minor] = [Number(version![1]), Number(version![2])];
		// fetchAvailableModels only returns current families (e.g. gemini-4-argon) to clients >= 1.3.0.
		expect(major > 1 || (major === 1 && minor >= 3), userAgent).toBe(true);
	});

	it("pins the client version from ANTIGRAVITY_CLIENT_VERSION, like the Anthropic version env", async () => {
		expect(resolveAntigravityClientVersion({})).toBe("1.5.29");
		expect(antigravityUserAgent({})).toBe(
			"antigravity/cli/1.5.29 (aidev_client; os_type=linux; arch=amd64; cl=1041714785; auth_method=consumer)",
		);
		expect(resolveAntigravityClientVersion({ ANTIGRAVITY_CLIENT_VERSION: "2.0.1" })).toBe("2.0.1");
		expect(resolveAntigravityClientVersion({ NOAGY_CLIENT_VERSION: "2.0.2" })).toBe("2.0.2");
		expect(() => resolveAntigravityClientVersion({ ANTIGRAVITY_CLIENT_VERSION: "latest" })).toThrow(
			"ANTIGRAVITY_CLIENT_VERSION must be a bare X.Y.Z version",
		);
		vi.stubEnv("ANTIGRAVITY_CLIENT_VERSION", "9.9.9");
		const { models } = await setup("project-a");
		let userAgent = "";
		vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
			userAgent = new Headers(init?.headers).get("user-agent") ?? "";
			return Response.json({ models: { "gemini-9-pro-low": {} } });
		});
		await models.refresh({ allowNetwork: true });
		expect(userAgent).toContain("antigravity/cli/9.9.9 ");
	});

	it("resolves display-name aliases to runtime keys, never MODEL enums", async () => {
		const found = await fetchAvailableRuntimeModel("fake-token", "fake-project", "gemini-9-pro-high", {
			fetch: async () =>
				Response.json({
					models: {
						MODEL_PLACEHOLDER_BAD: { displayName: "Gemini 9 Pro (High)" },
						"gemini-9-pro-high": { displayName: "Gemini 9 Pro (High)", model: "MODEL_REAL_ENUM" },
					},
				}),
		});
		expect(found).toEqual({ id: "gemini-9-pro-high", model: "MODEL_REAL_ENUM" });
	});

	it("exposes active consumer Gemini 4 and Claude 5.5 families natively and prevents stale models-store entries from downgrading baseline limits", async () => {
		const { models, modelsStore } = await setup("project-a");
		const neon = models.getModel("antigravity", "gemini-4-neon")!;
		const hydrogen = models.getModel("antigravity", "gemini-4-hydrogen")!;
		expect(neon).toMatchObject({
			name: "Gemini 4 Neon (Antigravity)",
			contextWindow: 1048576,
			maxTokens: 262144,
			cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
			thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
		});
		const carbon = models.getModel("antigravity", "gemini-4-carbon")!;
		const opus55 = models.getModel("antigravity", "claude-opus-5-5")!;
		const sonnet55 = models.getModel("antigravity", "claude-sonnet-5-5")!;
		expect(hydrogen).toMatchObject({
			name: "Gemini 4 Hydrogen (Antigravity)",
			contextWindow: 1048576,
			maxTokens: 262144,
			cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
			thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
		});
		expect(carbon).toMatchObject({
			name: "Gemini 4 Carbon (Antigravity)",
			contextWindow: 1048576,
			maxTokens: 262144,
			thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
		});
		expect(models.getModel("antigravity", "gemini-4-argon")).toBeUndefined();
		expect(models.getModel("antigravity", "gemini-3.8-flash")).toBeUndefined();
		expect(opus55).toMatchObject({
			contextWindow: 1000000,
			maxTokens: 128000,
			thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
		});
		expect(sonnet55).toMatchObject({
			contextWindow: 1000000,
			maxTokens: 128000,
			thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
		});

		expect(await sentModel(models, "gemini-4-neon", "low")).toMatchObject({
			model: "gemini-4-neon-low",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M534" },
			},
		});
		expect(await sentModel(models, "gemini-4-neon", "medium")).toMatchObject({
			model: "gemini-4-neon-medium",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M533" },
			},
		});
		expect(await sentModel(models, "gemini-4-neon", "high")).toMatchObject({
			model: "gemini-4-neon-high",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M532" },
			},
		});
		expect(await sentModel(models, "gemini-4-neon", "xhigh")).toMatchObject({
			model: "gemini-4-neon-xhigh",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M535" },
			},
		});
		expect(await sentModel(models, "gemini-4-hydrogen", "low")).toMatchObject({
			model: "gemini-4-hydrogen-low",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M527" },
			},
		});
		expect(await sentModel(models, "gemini-4-hydrogen", "medium")).toMatchObject({
			model: "gemini-4-hydrogen-medium",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M526" },
			},
		});
		expect(await sentModel(models, "gemini-4-hydrogen", "high")).toMatchObject({
			model: "gemini-4-hydrogen-high",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M525" },
			},
		});
		expect(await sentModel(models, "gemini-4-hydrogen", "xhigh")).toMatchObject({
			model: "gemini-4-hydrogen-xhigh",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M528" },
			},
		});
		expect(await sentModel(models, "gemini-4-carbon", "low")).toMatchObject({
			model: "gemini-4-carbon-low",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M438" },
			},
		});
		expect(await sentModel(models, "gemini-4-carbon", "medium")).toMatchObject({
			model: "gemini-4-carbon-medium",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M437" },
			},
		});
		expect(await sentModel(models, "gemini-4-carbon", "high")).toMatchObject({
			model: "gemini-4-carbon-high",
			request: {
				generationConfig: { maxOutputTokens: 262144 },
				labels: { model_enum: "MODEL_PLACEHOLDER_M427" },
			},
		});
		expect(await sentModel(models, "claude-opus-5-5", "high")).toMatchObject({
			model: "claude-opus-5-5-high",
			request: { labels: { model_enum: "MODEL_PLACEHOLDER_M402" } },
		});

		// Simulate stale models-store.json entries with smaller limits
		await modelsStore.write("antigravity", {
			checkedAt: Date.now(),
			models: [
				{
					...hydrogen,
					maxTokens: 65536,
				},
				{
					...carbon,
					maxTokens: 65536,
				},
				{
					...opus55,
					contextWindow: 250000,
					maxTokens: 64000,
				},
			],
		});
		const restored = await setup("project-a", modelsStore);
		await restored.models.refresh({ allowNetwork: false });
		expect(restored.models.getModel("antigravity", "gemini-4-hydrogen")).toMatchObject({
			contextWindow: 1048576,
			maxTokens: 262144,
		});
		expect(restored.models.getModel("antigravity", "gemini-4-carbon")).toMatchObject({
			contextWindow: 1048576,
			maxTokens: 262144,
		});
		expect(restored.models.getModel("antigravity", "claude-opus-5-5")).toMatchObject({
			contextWindow: 1000000,
			maxTokens: 128000,
		});
	});

	it("absorbs maxTokens and maxOutputTokens from fetchAvailableModels when synthesizing new dynamic families", async () => {
		const { models } = await setup("project-a");
		vi.stubGlobal("fetch", async () =>
			Response.json({
				models: {
					"claude-opus-6-0-low": {
						displayName: "Claude Opus 6.0 (Low)",
						model: "MODEL_PLACEHOLDER_M900",
						maxTokens: 2000000,
						maxOutputTokens: 256000,
						supportsThinking: true,
						supportsImages: true,
					},
					"claude-opus-6-0-high": {
						displayName: "Claude Opus 6.0 (High)",
						model: "MODEL_PLACEHOLDER_M901",
						maxTokens: 2000000,
						maxOutputTokens: 256000,
						supportsThinking: true,
						supportsImages: true,
					},
				},
			}),
		);
		await models.refresh({ allowNetwork: true });
		expect(models.getModel("antigravity", "claude-opus-6-0")).toMatchObject({
			contextWindow: 2000000,
			maxTokens: 256000,
			thinkingLevelMap: { low: "low", high: "high", medium: null },
		});
	});

	it("filters deactivated legacy chat families while preserving active baselines and image models on restore", async () => {
		const { modelsStore } = await setup("project-a");
		await modelsStore.write("antigravity", {
			checkedAt: Date.now(),
			models: [
				{
					id: "gemini-2.5-flash",
					name: "Gemini 2.5 Flash (Antigravity)",
					api: "antigravity-api",
					provider: "antigravity",
					baseUrl: "https://daily-cloudcode-pa.googleapis.com",
					input: ["text", "image"],
					cost: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
					contextWindow: 1048576,
					maxTokens: 65536,
					reasoning: true,
				} as any,
				{
					id: "gemini-4-argon",
					name: "Gemini 4 Argon (Antigravity)",
					api: "antigravity-api",
					provider: "antigravity",
					baseUrl: "https://daily-cloudcode-pa.googleapis.com",
					input: ["text", "image"],
					cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
					contextWindow: 1048576,
					maxTokens: 65536,
					reasoning: true,
				} as any,
				{
					type: "image",
					id: "gemini-3.1-flash-image",
					name: "Gemini 3.1 Flash Image",
					api: "antigravity-images",
					provider: "antigravity",
					baseUrl: "https://daily-cloudcode-pa.googleapis.com",
					input: ["text"],
					output: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		const restored = await setup("project-a", modelsStore);
		await restored.models.refresh({ allowNetwork: false });
		expect(restored.models.getModel("antigravity", "gemini-2.5-flash")).toBeUndefined();
		expect(restored.models.getModel("antigravity", "gemini-4-argon")).toBeUndefined();

		const hydrogen = restored.models.getModel("antigravity", "gemini-4-hydrogen");
		expect(hydrogen).toBeDefined();
		expect(hydrogen?.name).toBe("Gemini 4 Hydrogen (Antigravity)");
		expect((hydrogen as any)?.antigravityModelEnums?.["gemini-4-hydrogen"]).toBe("MODEL_PLACEHOLDER_M525");
		expect((hydrogen as any)?.antigravityModelEnums?.["gemini-4-hydrogen-xhigh"]).toBe("MODEL_PLACEHOLDER_M528");
		expect((hydrogen as any)?.antigravityModelEnums?.["gemini-4-hydrogen-low"]).toBe("MODEL_PLACEHOLDER_M527");
		const carbon = restored.models.getModel("antigravity", "gemini-4-carbon");
		expect(carbon).toBeDefined();
		expect(carbon?.name).toBe("Gemini 4 Carbon (Antigravity)");
		expect((carbon as any)?.antigravityModelEnums?.["gemini-4-carbon"]).toBe("MODEL_PLACEHOLDER_M437");
		expect((carbon as any)?.antigravityModelEnums?.["gemini-4-carbon-high"]).toBe("MODEL_PLACEHOLDER_M427");
		expect((carbon as any)?.antigravityModelEnums?.["gemini-4-carbon-low"]).toBe("MODEL_PLACEHOLDER_M438");

		const img = restored.models.getModelOfType("image", "antigravity", "gemini-3.1-flash-image");
		expect(img?.name).toBe("Gemini 3.1 Flash Image");
		const proImg = restored.models.getModelOfType("image", "antigravity", "gemini-3-pro-image");
		expect(proImg?.name).toBe("Gemini 3 Pro Image (Antigravity)");

		const all = restored.models.getAllModels("antigravity");
		const chatIndices = all.flatMap((m, i) => (isModelType(m, "chat") ? [i] : []));
		const imageIndices = all.flatMap((m, i) => (isModelType(m, "image") ? [i] : []));
		expect(Math.max(...chatIndices)).toBeLessThan(Math.min(...imageIndices));
	});

	it("detects intra-vendor tier mismatches, size mismatches, and novel brand mismatches in isFamilyVersionMismatch", async () => {
		const { isFamilyVersionMismatch, isSelectableRuntimeModelId } = await import(
			"../src/api/antigravity/grouping.ts"
		);

		// Gemini sub-family tier mismatches
		expect(isFamilyVersionMismatch("gemini-2.5-flash", "Gemini 2.5 Flash Lite")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-2.5-flash-lite", "Gemini 2.5 Flash")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-2.5-pro", "Gemini 2.5 Flash")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-4-carbon", "Gemini 4 Flash")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-4-hydrogen", "Gemini 4 Neon")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-4-hydrogen", "Gemini 4 Carbon")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-4-hydrogen", "Gemini 4 Flash")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-4-neon", "Gemini 4 Hydrogen")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-4-neon", "Gemini 4 Carbon")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-4-neon", "Gemini 4 Flash")).toBe(true);

		// Claude sub-family tier mismatches
		expect(isFamilyVersionMismatch("claude-opus-5-5", "Claude Sonnet 5.5")).toBe(true);
		expect(isFamilyVersionMismatch("claude-sonnet-5-5", "Claude Opus 5.5")).toBe(true);
		expect(isFamilyVersionMismatch("claude-3-5-sonnet", "Claude 3.5 Haiku")).toBe(true);

		// GPT-OSS size mismatches
		expect(isFamilyVersionMismatch("gpt-oss-120b", "GPT-OSS 20B")).toBe(true);
		expect(isFamilyVersionMismatch("gpt-oss-20b", "GPT-OSS 120B")).toBe(true);

		// Gemma version mismatches
		expect(isFamilyVersionMismatch("gemma-2-9b", "Gemma 3 9B")).toBe(true);

		// Novel / arbitrary vendor brand mismatches
		expect(isFamilyVersionMismatch("cohere-command-r", "Gemini 2.5 Pro")).toBe(true);
		expect(isFamilyVersionMismatch("gemini-2.5-pro", "Cohere Command R")).toBe(true);
		expect(isFamilyVersionMismatch("nova-pro", "Claude 3.5 Sonnet")).toBe(true);

		// Valid matches
		expect(isFamilyVersionMismatch("gemini-2.5-flash", "Gemini 2.5 Flash")).toBe(false);
		expect(isFamilyVersionMismatch("gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite")).toBe(false);
		expect(isFamilyVersionMismatch("gemini-4-carbon", "Gemini 4 Carbon")).toBe(false);
		expect(isFamilyVersionMismatch("gemini-4-hydrogen", "Gemini 4 Hydrogen")).toBe(false);
		expect(isFamilyVersionMismatch("gemini-4-neon", "Gemini 4 Neon")).toBe(false);
		expect(isFamilyVersionMismatch("claude-opus-5-5", "Claude Opus 5.5")).toBe(false);
		expect(isFamilyVersionMismatch("gpt-oss-120b", "GPT-OSS 120B")).toBe(false);

		// Active consumer families pass; retired/deactivated families and internal slots are blocked
		expect(isSelectableRuntimeModelId("gemma-2-9b")).toBe(true);
		expect(isSelectableRuntimeModelId("gemini-4-carbon")).toBe(true);
		expect(isSelectableRuntimeModelId("gemini-4-hydrogen")).toBe(true);
		expect(isSelectableRuntimeModelId("claude-sonnet-5-5")).toBe(true);
		expect(isSelectableRuntimeModelId("gemini-2.5-flash")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-3.8-flash")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-4-argon")).toBe(false);
		expect(isSelectableRuntimeModelId("claude-3-5-sonnet")).toBe(false);
		expect(isSelectableRuntimeModelId("gpt-oss-120b")).toBe(false);
		expect(isSelectableRuntimeModelId("chat_123")).toBe(false);

		expect(isSelectableRuntimeModelId("gemini-4-hydrogen-sonar")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-4-hydrogen-tiered-high")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-4-hydrogen-tiered-xhigh")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-4-carbon-tiered")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-flash-worker-agy")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-pro-orchestrator-argon")).toBe(false);
		expect(isSelectableRuntimeModelId("gemini-pro-agent")).toBe(false);
	});

	it("recovers valid display name when a group contains both corrupt and clean variant display names", async () => {
		const { models } = await setup("project-a");
		vi.stubGlobal("fetch", async () =>
			Response.json({
				models: {
					"gemini-9-nova-thinking": {
						displayName: "Gemini 4 Carbon (Thinking)",
						model: "MODEL_NOVA_THINKING",
					},
					"gemini-9-nova-low": {
						displayName: "Gemini 9 Nova (Low)",
						model: "MODEL_NOVA_LOW",
					},
				},
			}),
		);
		await models.refresh({ allowNetwork: true });
		const nova = models.getModel("antigravity", "gemini-9-nova");
		expect(nova).toBeDefined();
		expect(nova?.name).toBe("Gemini 9 Nova (Antigravity)");
	});

	it("merges disjoint model enums and supplies fallback routing for dynamic models from models-store", async () => {
		const { modelsStore } = await setup("project-a");
		await modelsStore.write("antigravity", {
			checkedAt: Date.now(),
			models: [
				{
					id: "gemini-9-nova",
					name: "Gemini 9 Nova (Antigravity)",
					api: "antigravity-api",
					provider: "antigravity",
					baseUrl: "https://daily-cloudcode-pa.googleapis.com",
					input: ["text", "image"],
					cost: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
					contextWindow: 1048576,
					maxTokens: 65536,
					reasoning: true,
					antigravityModelEnums: { "gemini-9-nova": "ENUM_NOVA" },
				} as any,
				{
					id: "gemini-9-pulsar",
					name: "Gemini 9 Pulsar (Antigravity)",
					api: "antigravity-api",
					provider: "antigravity",
					baseUrl: "https://daily-cloudcode-pa.googleapis.com",
					input: ["text", "image"],
					cost: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
					contextWindow: 1048576,
					maxTokens: 65536,
					reasoning: true,
					antigravityModelEnums: { "gemini-9-pulsar": "ENUM_PULSAR" },
				} as any,
			],
		});

		const restored = await setup("project-a", modelsStore);
		await restored.models.refresh({ allowNetwork: false });

		const nova = restored.models.getModel("antigravity", "gemini-9-nova");
		const pulsar = restored.models.getModel("antigravity", "gemini-9-pulsar");

		expect((nova as any)?.antigravityModelEnums?.["gemini-9-nova"]).toBe("ENUM_NOVA");
		expect((nova as any)?.antigravityModelEnums?.["gemini-9-pulsar"]).toBe("ENUM_PULSAR");
		expect((pulsar as any)?.antigravityModelEnums?.["gemini-9-nova"]).toBe("ENUM_NOVA");
		expect((pulsar as any)?.antigravityModelEnums?.["gemini-9-pulsar"]).toBe("ENUM_PULSAR");

		expect((pulsar as any)?.antigravityRouting).toBeDefined();
		expect((pulsar as any)?.antigravityRouting?.defaultRequestId).toBe("gemini-9-pulsar");
		expect((pulsar as any)?.antigravityRouting?.off).toBe("gemini-9-pulsar");
	});
});

describe("Antigravity catalog retirement", () => {
	const flash = (tagTitle?: string) => ({
		displayName: "x",
		supportsThinking: true,
		...(tagTitle ? { tagTitle } : {}),
	});

	it("hides a family whose every variant is tagged Leaving Soon, including its static baseline", () => {
		const catalog = buildAntigravityCatalog(
			{
				"gemini-4-carbon-low": { ...flash("Fast"), displayName: "Gemini 4 Carbon (Low)" },
				"gemini-4-carbon-high": { ...flash("Fast"), displayName: "Gemini 4 Carbon (High)" },
				"gemini-4-hydrogen-low": { ...flash("Leaving Soon"), displayName: "Gemini 4 Hydrogen (Low)" },
				"gemini-4-hydrogen-high": { ...flash("Leaving Soon"), displayName: "Gemini 4 Hydrogen (High)" },
				"gemini-4-neon-low": { ...flash("Leaving Soon"), displayName: "Gemini 4 Neon (Low)" },
				"gemini-4-neon-high": { ...flash("Leaving Soon"), displayName: "Gemini 4 Neon (High)" },
			},
			{ models: ANTIGRAVITY_MODELS, routing: ANTIGRAVITY_ROUTING },
		);
		const ids = catalog.models.map((model) => model.id);
		expect(ids).toContain("gemini-4-carbon");
		expect(ids).not.toContain("gemini-4-hydrogen");
		expect(ids).not.toContain("gemini-4-neon");
		expect(catalog.retired).toEqual(expect.arrayContaining(["gemini-4-hydrogen", "gemini-4-neon"]));
	});

	it("keeps a family while any variant is untagged", () => {
		const catalog = buildAntigravityCatalog(
			{
				"gemini-4-hydrogen-low": { ...flash("Leaving Soon"), displayName: "Gemini 4 Hydrogen (Low)" },
				"gemini-4-hydrogen-high": { ...flash(), displayName: "Gemini 4 Hydrogen (High)" },
			},
			{ models: ANTIGRAVITY_MODELS, routing: ANTIGRAVITY_ROUTING },
		);
		expect(catalog.models.map((model) => model.id)).toContain("gemini-4-hydrogen");
		expect(catalog.retired).not.toContain("gemini-4-hydrogen");
	});

	const liveActiveConsumerCatalog = () => ({
		"gemini-4-carbon-low": { ...flash("New"), displayName: "Gemini 4 Carbon (Low)" },
		"gemini-4-carbon-medium": { ...flash("New"), displayName: "Gemini 4 Carbon (Medium)" },
		"gemini-4-carbon-high": { ...flash("New"), displayName: "Gemini 4 Carbon (High)" },
		"gemini-4-hydrogen-low": { ...flash("New"), displayName: "Gemini 4 Hydrogen (Low)" },
		"gemini-4-hydrogen-medium": { ...flash("New"), displayName: "Gemini 4 Hydrogen (Medium)" },
		"gemini-4-hydrogen-high": { ...flash("New"), displayName: "Gemini 4 Hydrogen (High)" },
		"gemini-4-hydrogen-xhigh": { ...flash("New"), displayName: "Gemini 4 Hydrogen (XHigh)" },
		"gemini-4-neon-low": { ...flash("New"), displayName: "Gemini 4 Neon (Low)" },
		"gemini-4-neon-medium": { ...flash("New"), displayName: "Gemini 4 Neon (Medium)" },
		"gemini-4-neon-high": { ...flash("New"), displayName: "Gemini 4 Neon (High)" },
		"gemini-4-neon-xhigh": { ...flash("New"), displayName: "Gemini 4 Neon (XHigh)" },
		"claude-opus-5-5-low": { ...flash(), displayName: "Claude Opus 5.5 (Low)" },
		"claude-opus-5-5-high": { ...flash(), displayName: "Claude Opus 5.5 (High)" },
		"claude-sonnet-5-5-low": { ...flash(), displayName: "Claude Sonnet 5.5 (Low)" },
		"claude-sonnet-5-5-high": { ...flash(), displayName: "Claude Sonnet 5.5 (High)" },
	});

	it("contains only active consumer Gemini 4 and Claude 5.5 families in the static baseline", () => {
		expect(ANTIGRAVITY_MODELS.map((model) => model.id).sort()).toEqual([
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"gemini-4-carbon",
			"gemini-4-hydrogen",
			"gemini-4-neon",
		]);
	});

	it("retires baseline families the live catalog stopped listing", () => {
		const catalog = buildAntigravityCatalog(liveActiveConsumerCatalog(), {
			models: ANTIGRAVITY_MODELS,
			routing: ANTIGRAVITY_ROUTING,
		});
		expect(catalog.retired).toEqual([]);
		expect(catalog.models.map((model) => model.id).sort()).toEqual([
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"gemini-4-carbon",
			"gemini-4-hydrogen",
			"gemini-4-neon",
		]);
	});

	it("groups -xhigh variants into the parent family instead of splitting a separate model", () => {
		const catalog = buildAntigravityCatalog(
			{
				"gemini-4-hydrogen-low": { ...flash("New"), displayName: "Gemini 4 Hydrogen (Low)" },
				"gemini-4-hydrogen-medium": { ...flash("New"), displayName: "Gemini 4 Hydrogen (Medium)" },
				"gemini-4-hydrogen-high": { ...flash("New"), displayName: "Gemini 4 Hydrogen (High)" },
				"gemini-4-hydrogen-xhigh": { ...flash("New"), displayName: "Gemini 4 Hydrogen (XHigh)" },
				"gemini-9-nova-low": { ...flash("New"), displayName: "Gemini 9 Nova (Low)", maxOutputTokens: 262144 },
				"gemini-9-nova-xhigh": { ...flash("New"), displayName: "Gemini 9 Nova (XHigh)", maxOutputTokens: 262144 },
			},
			{ models: ANTIGRAVITY_MODELS, routing: ANTIGRAVITY_ROUTING },
		);
		expect(catalog.models.find((m) => m.id === "gemini-4-hydrogen-xhigh")).toBeUndefined();
		expect(catalog.models.find((m) => m.id === "gemini-9-nova-xhigh")).toBeUndefined();
		expect(catalog.models.find((m) => m.id === "gemini-9-nova")).toMatchObject({
			name: "Gemini 9 Nova (Antigravity)",
			maxTokens: 262144,
			thinkingLevelMap: { low: "low", medium: null, high: null, xhigh: "xhigh" },
		});
		expect(catalog.routing["gemini-9-nova"]?.routing?.xhigh).toBe("gemini-9-nova-xhigh");
	});

	it("hides server-side sonar, tiered-effort, and worker-agy slots that agy models never lists", () => {
		const catalog = buildAntigravityCatalog(
			{
				"gemini-4-hydrogen-low": { ...flash("New"), displayName: "Gemini 4 Hydrogen (Low)" },
				"gemini-4-hydrogen-high": { ...flash("New"), displayName: "Gemini 4 Hydrogen (High)" },
				"gemini-4-hydrogen-sonar": { ...flash("New"), displayName: "Gemini 4 Hydrogen (Sonar)" },
				"gemini-4-hydrogen-tiered-high": { ...flash("New"), displayName: "Gemini 4 Hydrogen (High)" },
				"gemini-4-hydrogen-tiered-xhigh": { ...flash("New"), displayName: "Gemini 4 Hydrogen (XHigh)" },
				"gemini-flash-worker-agy": { ...flash("New"), displayName: "Gemini Flash Worker (AGY)" },
			},
			{ models: ANTIGRAVITY_MODELS, routing: ANTIGRAVITY_ROUTING },
		);
		const ids = catalog.models.map((model) => model.id);
		expect(ids).toContain("gemini-4-hydrogen");
		expect(ids).not.toContain("gemini-4-hydrogen-sonar");
		expect(ids).not.toContain("gemini-4-hydrogen-tiered");
		expect(ids).not.toContain("gemini-flash-worker-agy");
		expect(Object.keys(catalog.routing)).not.toContain("gemini-4-hydrogen-sonar");
	});

	it("keeps removed families hidden after an offline restart from the models store", async () => {
		const modelsStore = new InMemoryModelsStore();
		const { models } = await setup("project-a", modelsStore);
		vi.stubGlobal("fetch", async () => Response.json({ models: liveActiveConsumerCatalog() }));
		expect((await models.refresh({ allowNetwork: true })).errors.size).toBe(0);
		for (const id of ["gemini-3.5-flash", "gemini-3.8-flash", "gemini-4-argon", "gpt-oss-120b"]) {
			expect(models.getModel("antigravity", id)).toBeUndefined();
		}
		const restored = await setup("project-a", modelsStore);
		await restored.models.refresh({ allowNetwork: false });
		for (const id of ["gemini-3.5-flash", "gemini-3.8-flash", "gemini-4-argon", "gpt-oss-120b"]) {
			expect(restored.models.getModel("antigravity", id)).toBeUndefined();
		}
		expect(restored.models.getModel("antigravity", "gemini-4-carbon")).toBeDefined();
	});

	it("does not re-add retired models from the static baseline when restoring the models store", async () => {
		const modelsStore = new InMemoryModelsStore();
		const first = await setup("project-a", modelsStore);
		const carbon = first.models.getModel("antigravity", "gemini-4-carbon")!;
		await modelsStore.write("antigravity", {
			checkedAt: Date.now(),
			models: [{ ...carbon, antigravityRetired: ["gemini-4-neon"] } as AntigravityModel],
		});
		const restored = await setup("project-a", modelsStore);
		await restored.models.refresh({ allowNetwork: false });
		expect(restored.models.getModel("antigravity", "gemini-4-carbon")).toBeDefined();
		expect(restored.models.getModel("antigravity", "gemini-4-neon")).toBeUndefined();
	});
});

it.each([false, true])("uses only a discovered replacement after 404 (replacement=%s)", async (replacement) => {
	const { models } = await setup("project-a");
	const runtimes: string[] = [];
	const result = await models.completeSimple(
		models.getModel("antigravity", "gemini-4-carbon")!,
		{ messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
		{
			reasoning: "high",
			fetch: async (url, init) => {
				if (String(url).includes("fetchAvailableModels"))
					return Response.json({
						models: replacement
							? { "gemini-alias-agent": { displayName: "Gemini 4 Carbon (High)", model: "MODEL_LIVE" } }
							: {},
					});
				const payload = JSON.parse(String(init?.body));
				runtimes.push(payload.model);
				if (payload.model === "gemini-alias-agent")
					return new Response(
						'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
					);
				return Response.json({ error: { message: "not found" } }, { status: 404 });
			},
		},
	);
	expect(runtimes.every((id) => id === "gemini-4-carbon-high" || (replacement && id === "gemini-alias-agent"))).toBe(
		true,
	);
	expect(result.stopReason, result.errorMessage).toBe(replacement ? "stop" : "error");
	if (replacement) expect(result.responseModel).toBe("gemini-alias-agent");
});
