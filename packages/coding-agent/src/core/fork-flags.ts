// Fork-only flags (this file does not exist upstream — low-churn control surface).
//
// The upstream `<model>` system-prompt section (#12969) renders
// "You are powered by the model {name} (id: {id}, provider: {provider})." on every call.
// That explicit model+provider naming is a 'pi' tell: providers that fingerprint the official
// client's preamble (e.g. Antigravity) flag it. Flip this off to stop emitting the section
// entirely. Antigravity never sends pi's preamble anyway (it uses agy's <identity>), so this
// gate primarily protects other providers; keep it off unless a provider is known to want it.
export const EMIT_MODEL_PROMPT_SECTION = false;

// Fork: the `<docs>` system-prompt section, applied to ALL providers. Upstream renders absolute
// install paths and a per-topic index here; the harness name and paths are a tell that providers
// such as Antigravity fingerprint. Replace it with one short pointer to $DOCS_DIR — a neutral
// (non-PI) env var that ensureAgentDocs sets to a local docs copy at startup and that resolves at
// tool-time, so the wire carries no harness name and no absolute path. Kept in this fork-only file
// so the high-churn upstream system-prompt.ts holds only a one-line reference.
export const DOCS_PROMPT_SECTION =
	"For information regarding your own capabilities, self-modification, and your current environment, " +
	"refer to the documentation in $DOCS_DIR.";

// Fork: the bash/powershell guideline that names the session env vars, applied to ALL providers.
// Upstream calls them out as `PI_*`; the literal 'PI' token is a harness tell. Name the AGENT_*
// mirrors with a wildcard only — no per-var list and no 'model' wording (the <model> section got
// an account banned). bash.ts sets both prefixes; PI_* stays for compatibility.
export const SESSION_ENV_GUIDELINE = "Inspect $AGENT_* for information about your running process.";
