// Adapted from pi-antigravity (MIT), Copyright (c) 2026 Rahul Arya.
// See LICENSE in this directory.
import { clampThinkingLevel } from "../../models.ts";
import type { Api, Model, ThinkingLevel } from "../../types.ts";
import {
	getDisabledGoogleThinkingConfig,
	resolveGoogleThinkingLevel,
	toGoogleThinkingLevel,
	usesGoogleThinkingLevel,
} from "../google-shared.ts";

type ProviderModelConfig = Omit<Model<"antigravity-api">, "api" | "provider" | "baseUrl">;

import { ThinkingEffort } from "./enums.ts";
import type { AntigravityRouting, ThinkingWire } from "./types.ts";

/**
 * Public selectable model IDs → backend request model IDs by thinking effort.
 *
 * Active consumer families mirror `agy` (`gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`,
 * `claude-opus-5-5`, `claude-sonnet-5-5`); deactivated/internal slots are filtered by
 * `isBlockedAntigravityModelId`.
 */
export const ANTIGRAVITY_ROUTING: Record<string, AntigravityRouting> = {
	"gemini-4-neon": {
		off: "gemini-4-neon-low",
		routing: {
			minimal: "gemini-4-neon-low",
			low: "gemini-4-neon-low",
			medium: "gemini-4-neon-medium",
			high: "gemini-4-neon-high",
			xhigh: "gemini-4-neon-xhigh",
		},
		defaultRequestId: "gemini-4-neon-low",
	},
	"gemini-4-hydrogen": {
		off: "gemini-4-hydrogen-low",
		routing: {
			minimal: "gemini-4-hydrogen-low",
			low: "gemini-4-hydrogen-low",
			medium: "gemini-4-hydrogen-medium",
			high: "gemini-4-hydrogen-high",
			xhigh: "gemini-4-hydrogen-xhigh",
		},
		defaultRequestId: "gemini-4-hydrogen-low",
	},
	"gemini-4-carbon": {
		off: "gemini-4-carbon-low",
		routing: {
			minimal: "gemini-4-carbon-low",
			low: "gemini-4-carbon-low",
			medium: "gemini-4-carbon-medium",
			high: "gemini-4-carbon-high",
			xhigh: "gemini-4-carbon-high",
		},
		defaultRequestId: "gemini-4-carbon-low",
	},
	"claude-opus-5-5": {
		off: "claude-opus-5-5-low",
		routing: {
			minimal: "claude-opus-5-5-low",
			low: "claude-opus-5-5-low",
			medium: "claude-opus-5-5-medium",
			high: "claude-opus-5-5-high",
			xhigh: "claude-opus-5-5-high",
		},
		defaultRequestId: "claude-opus-5-5-low",
	},
	"claude-sonnet-5-5": {
		off: "claude-sonnet-5-5-low",
		routing: {
			minimal: "claude-sonnet-5-5-low",
			low: "claude-sonnet-5-5-low",
			medium: "claude-sonnet-5-5-medium",
			high: "claude-sonnet-5-5-high",
			xhigh: "claude-sonnet-5-5-high",
		},
		defaultRequestId: "claude-sonnet-5-5-low",
	},
};

/**
 * Maximum output tokens per turn, by model/runtime ID. Gemini 4 models decode at most 65536 tokens
 * per request and end with CONTINUATION above that; the stream resumes with the continuation token
 * (streamResponse), so carbon, hydrogen, and neon reach the 262144 the backend advertises over several requests.
 */
export const RUNTIME_MAX_OUTPUT_TOKENS: Record<string, number> = {
	"gemini-4-neon": 262144,
	"gemini-4-neon-low": 262144,
	"gemini-4-neon-medium": 262144,
	"gemini-4-neon-high": 262144,
	"gemini-4-neon-xhigh": 262144,
	"gemini-4-hydrogen": 262144,
	"gemini-4-hydrogen-low": 262144,
	"gemini-4-hydrogen-medium": 262144,
	"gemini-4-hydrogen-high": 262144,
	"gemini-4-hydrogen-xhigh": 262144,
	"gemini-4-carbon": 262144,
	"gemini-4-carbon-low": 262144,
	"gemini-4-carbon-medium": 262144,
	"gemini-4-carbon-high": 262144,
	"claude-opus-5-5": 128000,
	"claude-opus-5-5-low": 128000,
	"claude-opus-5-5-medium": 128000,
	"claude-opus-5-5-high": 128000,
	"claude-sonnet-5-5": 128000,
	"claude-sonnet-5-5-low": 128000,
	"claude-sonnet-5-5-medium": 128000,
	"claude-sonnet-5-5-high": 128000,
};

export function getMaxOutputTokens(modelId: string, runtimeModel?: string): number {
	if (runtimeModel && RUNTIME_MAX_OUTPUT_TOKENS[runtimeModel] !== undefined) {
		return RUNTIME_MAX_OUTPUT_TOKENS[runtimeModel];
	}
	if (RUNTIME_MAX_OUTPUT_TOKENS[modelId] !== undefined) {
		return RUNTIME_MAX_OUTPUT_TOKENS[modelId];
	}
	if (runtimeModel) {
		if (runtimeModel.startsWith("claude-opus-5") || runtimeModel.startsWith("claude-sonnet-5")) return 128000;
		if (runtimeModel.startsWith("claude-")) return 64000;
		if (runtimeModel.startsWith("gemini-4-")) return 262144;
		if (runtimeModel.startsWith("gemini-")) return 65536;
	}
	return 8192;
}

const geminiHydrogenCost = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
const geminiProCost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 };
const geminiNeonCost = { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 };
const claudeSonnetCost = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
const claudeOpusCost = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

// A null entry is intentionally hidden by Pi. Do not collapse levels that happen to
// route to the same runtime ID: the UI must reflect the levels the backend advertises.
const thinkingLevelMaps = {
	lowMediumHighXhigh: {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: null,
	},
	lowMediumHigh: {
		off: null,
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: null,
		max: null,
	},
} satisfies Record<string, ProviderModelConfig["thinkingLevelMap"]>;

/** Active consumer Antigravity models, collapsed to public Pi model IDs. */
export const ANTIGRAVITY_MODELS: ProviderModelConfig[] = [
	{
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5 (Antigravity)",
		reasoning: true,
		thinkingLevelMap: thinkingLevelMaps.lowMediumHigh,
		input: ["text", "image"],
		cost: claudeOpusCost,
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	{
		id: "claude-sonnet-5-5",
		name: "Claude Sonnet 5.5 (Antigravity)",
		reasoning: true,
		thinkingLevelMap: thinkingLevelMaps.lowMediumHigh,
		input: ["text", "image"],
		cost: claudeSonnetCost,
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon (Antigravity)",
		reasoning: true,
		thinkingLevelMap: thinkingLevelMaps.lowMediumHigh,
		input: ["text", "image"],
		cost: geminiProCost,
		contextWindow: 1048576,
		maxTokens: 262144,
	},
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon (Antigravity)",
		reasoning: true,
		thinkingLevelMap: thinkingLevelMaps.lowMediumHighXhigh,
		input: ["text", "image"],
		cost: geminiNeonCost,
		contextWindow: 1048576,
		maxTokens: 262144,
	},
	{
		id: "gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen (Antigravity)",
		reasoning: true,
		thinkingLevelMap: thinkingLevelMaps.lowMediumHighXhigh,
		input: ["text", "image"],
		cost: geminiHydrogenCost,
		contextWindow: 1048576,
		maxTokens: 262144,
	},
];

/** Resolve public model id + thinking effort to Antigravity runtime model id. */
export function getAntigravityRequestModelId(modelId: string, effort: string | undefined): string {
	const r = ANTIGRAVITY_ROUTING[modelId];
	if (!r) return modelId;

	if (effort === undefined || effort === "off") {
		return r.off ?? r.routing?.minimal ?? r.routing?.low ?? r.defaultRequestId ?? modelId;
	}

	const effortKey = effort as ThinkingEffort;
	if (effortKey === ThinkingEffort.Xhigh) {
		return (
			r.routing?.xhigh ??
			r.routing?.high ??
			r.routing?.low ??
			r.routing?.minimal ??
			r.off ??
			r.defaultRequestId ??
			modelId
		);
	}

	return r.routing?.[effortKey] ?? r.routing?.low ?? r.routing?.minimal ?? r.off ?? r.defaultRequestId ?? modelId;
}

export type { ThinkingWire };

export const ANTIGRAVITY_MODEL_ENUM: Record<string, string> = {
	// Gemini 4 Neon
	"gemini-4-neon": "MODEL_PLACEHOLDER_M532",
	"gemini-4-neon-xhigh": "MODEL_PLACEHOLDER_M535",
	"gemini-4-neon-high": "MODEL_PLACEHOLDER_M532",
	"gemini-4-neon-medium": "MODEL_PLACEHOLDER_M533",
	"gemini-4-neon-low": "MODEL_PLACEHOLDER_M534",
	// Gemini 4 Hydrogen
	"gemini-4-hydrogen": "MODEL_PLACEHOLDER_M525",
	"gemini-4-hydrogen-xhigh": "MODEL_PLACEHOLDER_M528",
	"gemini-4-hydrogen-high": "MODEL_PLACEHOLDER_M525",
	"gemini-4-hydrogen-medium": "MODEL_PLACEHOLDER_M526",
	"gemini-4-hydrogen-low": "MODEL_PLACEHOLDER_M527",
	// Gemini 4 Carbon
	"gemini-4-carbon": "MODEL_PLACEHOLDER_M437",
	"gemini-4-carbon-high": "MODEL_PLACEHOLDER_M427",
	"gemini-4-carbon-medium": "MODEL_PLACEHOLDER_M437",
	"gemini-4-carbon-low": "MODEL_PLACEHOLDER_M438",
	// Claude 5.5
	"claude-opus-5-5": "MODEL_PLACEHOLDER_M400",
	"claude-opus-5-5-low": "MODEL_PLACEHOLDER_M400",
	"claude-opus-5-5-medium": "MODEL_PLACEHOLDER_M401",
	"claude-opus-5-5-high": "MODEL_PLACEHOLDER_M402",
	"claude-sonnet-5-5": "MODEL_PLACEHOLDER_M403",
	"claude-sonnet-5-5-low": "MODEL_PLACEHOLDER_M403",
	"claude-sonnet-5-5-medium": "MODEL_PLACEHOLDER_M404",
	"claude-sonnet-5-5-high": "MODEL_PLACEHOLDER_M405",
};

export function getModelEnum(id: string): string | undefined {
	return ANTIGRAVITY_MODEL_ENUM[id] ?? ANTIGRAVITY_MODEL_ENUM[getAntigravityRequestModelId(id, undefined)];
}

/**
 * Human-readable model name as the Antigravity client shows it in <USER_SETTINGS_CHANGE>
 * blocks (e.g. "Gemini 4 Carbon (High)", "Claude Sonnet 5.5 (Medium)").
 * Accepts public and runtime ids; falls back to the raw id for unknown families.
 */
export function antigravityDisplayModelName(id: string): string {
	const effort = /-(low|medium|high|xhigh|extra-low|thinking)$/.exec(id)?.[1];
	const base = effort ? id.slice(0, id.length - effort.length - 1) : id;
	// Words: title-case, uppercase known acronyms, and join version segments ("5","5" → "5.5").
	const words = base.split("-").map((word) => {
		if (/^gpt$/i.test(word)) return "GPT";
		if (/^oss$/i.test(word)) return "OSS";
		return /^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1);
	});
	const title = words.reduce((joined: string[], word) => {
		const previous = joined.at(-1);
		if (previous !== undefined && /^\d+(\.[\db]+)?$/.test(previous) && /^\d/.test(word)) {
			joined[joined.length - 1] = `${previous}.${word}`;
		} else {
			joined.push(word);
		}
		return joined;
	}, []);
	const name = title.join(" ");
	if (!effort || effort === "thinking") return effort ? `${name} (Thinking)` : name;
	// agy spells the tier "XHigh" (capture 2026-12-11), not title-cased "Xhigh".
	const labelEffort =
		effort === "extra-low" ? "Low" : effort === "xhigh" ? "XHigh" : effort.charAt(0).toUpperCase() + effort.slice(1);
	return `${name} (${labelEffort})`;
}

export function getThinkingConfig(model: Model<Api>, effort: string | undefined): ThinkingWire | undefined {
	const modelId = model.id;
	if (modelId.startsWith("claude-")) {
		// The bridge ignores thinkingConfig for Claude: the runtime id suffix (-low/-medium/-high)
		// is the only effort control. Live probe 2026-10-24 on claude-sonnet-5-5-high: budgets 1024
		// and 16384, includeThoughts alone, and no thinkingConfig at all returned HTTP 200 with the
		// same output token counts (~3.2k-3.8k, thinking included) and a summarized thinking block;
		// claude-sonnet-5-5-low with includeThoughts:false/thinkingBudget:0 still streamed thinking.
		// Nothing we send binds, so send nothing.
		return undefined;
	}
	if (modelId.startsWith("gpt-oss-")) {
		if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
		return { includeThoughts: true, thinkingBudget: 8192 };
	}
	if (modelId.startsWith("gemini-")) {
		const googleModel = model;
		if (usesGoogleThinkingLevel(googleModel)) {
			if (!effort || effort === "off") {
				if (modelId === "gemini-3-flash") return undefined;
				const disabled = getDisabledGoogleThinkingConfig(googleModel);
				return disabled.thinkingLevel
					? { includeThoughts: false, thinkingLevel: disabled.thinkingLevel }
					: undefined;
			}
			const level = clampThinkingLevel(googleModel, effort as ThinkingLevel);
			if (level === "off") return undefined;
			const apiLevel = toGoogleThinkingLevel(resolveGoogleThinkingLevel(googleModel, level));
			return {
				includeThoughts: true,
				// agy emits xhigh as the numeric 100, low/medium/high as strings (snoop capture 2026-12-11).
				thinkingLevel: apiLevel === "XHIGH" ? 100 : apiLevel,
			};
		}
		if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
		return {
			includeThoughts: true,
			thinkingBudget: effort === "high" || effort === "xhigh" ? -1 : effort === "medium" ? 4_000 : 1_000,
		};
	}
	return undefined;
}
