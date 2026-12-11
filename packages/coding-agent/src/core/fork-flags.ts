// Fork-only flags (this file does not exist upstream — low-churn control surface).
//
// The upstream `<model>` system-prompt section (#12969) renders
// "You are powered by the model {name} (id: {id}, provider: {provider})." on every call.
// That explicit model+provider naming is a 'pi' tell: providers that fingerprint the official
// client's preamble (e.g. Antigravity) flag it. Flip this off to stop emitting the section
// entirely. Antigravity never sends pi's preamble anyway (it uses agy's <identity>), so this
// gate primarily protects other providers; keep it off unless a provider is known to want it.
export const EMIT_MODEL_PROMPT_SECTION = false;
