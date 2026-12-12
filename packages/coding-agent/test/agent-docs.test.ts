import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.ts";
import { ENV_DOCS_DIR, ensureAgentDocs, getAgentDocsDir } from "../src/core/agent-docs.ts";

describe("ensureAgentDocs (fork local docs copy)", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-agent-docs-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("copies the shipped docs into the config dir and exposes the neutral DOCS_DIR", () => {
		ensureAgentDocs();
		const docsDir = getAgentDocsDir();
		expect(docsDir).toBe(join(agentDir, "docs"));
		expect(process.env[ENV_DOCS_DIR]).toBe(docsDir);
		// The env var is deliberately not PI_-prefixed (no harness tell in the prompt).
		expect(ENV_DOCS_DIR).toBe("DOCS_DIR");
		// A representative shipped doc and the version marker are present.
		expect(existsSync(join(docsDir, "codemode.md"))).toBe(true);
		expect(readFileSync(join(docsDir, ".pi-docs-version"), "utf8").trim()).toBe(VERSION);
	});

	it("does not re-copy when the version marker already matches", () => {
		ensureAgentDocs();
		const docsDir = getAgentDocsDir();
		const sentinel = join(docsDir, "sentinel.md");
		writeFileSync(sentinel, "keep me");
		ensureAgentDocs();
		// A matching marker skips the copy, so a file added after the first copy survives.
		expect(existsSync(sentinel)).toBe(true);
	});

	it("re-copies and refreshes the marker when the version marker is stale", () => {
		ensureAgentDocs();
		const docsDir = getAgentDocsDir();
		writeFileSync(join(docsDir, ".pi-docs-version"), "0.0.0-old\n");
		ensureAgentDocs();
		// A stale marker triggers a fresh copy over the directory and rewrites the marker.
		expect(readFileSync(join(docsDir, ".pi-docs-version"), "utf8").trim()).toBe(VERSION);
		expect(existsSync(join(docsDir, "codemode.md"))).toBe(true);
	});
});
