// Fork: keep a local copy of the shipped documentation in the agent config directory
// (~/.pi/agent/docs) so the system prompt can point at it through DOCS_DIR without
// embedding absolute install paths or a harness name. Living outside the install tree, the
// copy does not clash with upstream syncs; a version marker re-copies it when the install
// changes. The env var is deliberately NOT PI_-prefixed: the prompt references it as
// $DOCS_DIR for ALL providers, and a 'PI' token in the system instruction is a harness tell.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, getDocsPath, VERSION } from "../config.ts";

/** Environment variable naming the local documentation directory for the model's tools. */
export const ENV_DOCS_DIR = "DOCS_DIR";

/** The local documentation directory inside the agent config dir. */
export function getAgentDocsDir(): string {
	return join(getAgentDir(), "docs");
}

/**
 * Copy the shipped docs into the agent config dir when missing or stale, and expose the
 * directory as DOCS_DIR. Best-effort: a read-only config dir leaves the prompt pointing
 * at a directory that may not exist rather than failing startup.
 */
export function ensureAgentDocs(): void {
	const target = getAgentDocsDir();
	const marker = join(target, ".pi-docs-version");
	try {
		if (!existsSync(marker) || readFileSync(marker, "utf8").trim() !== VERSION) {
			mkdirSync(target, { recursive: true });
			cpSync(getDocsPath(), target, { recursive: true });
			writeFileSync(marker, `${VERSION}\n`);
		}
	} catch {
		// Best-effort: docs stay wherever the last successful copy left them.
	}
	process.env[ENV_DOCS_DIR] = target;
}
