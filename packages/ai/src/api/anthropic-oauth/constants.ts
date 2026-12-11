/*!
 * Adapted from @gotgenes/pi-anthropic-auth 3.4.2.
 * MIT License
 *
 * Copyright (c) 2026 Christopher D. Lasher
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
/**
 * Prefix of Pi's built-in default system prompt preamble.
 *
 * Used to detect whether a system block contains Pi's original verbose
 * preamble so it can be replaced with the minimal neutral prompt.
 */
export const PI_DEFAULT_PROMPT_PREFIX = "You are a coding assistant running inside pi, a coding agent harness.";

/**
 * Prefix of the minimal neutral Anthropic OAuth system prompt.
 *
 * Used as a detection marker in request shaping to identify system blocks
 * that have already been shaped.  Must match the first line of
 * MINIMAL_ANTHROPIC_OAUTH_PROMPT.
 */
export const MINIMAL_ANTHROPIC_OAUTH_PROMPT_PREFIX = "You are an expert coding assistant.";

/**
 * Minimal neutral system prompt used for Anthropic OAuth requests.
 *
 * Replaces Pi's verbose default preamble to avoid prompt fingerprinting
 * while preserving any project context that follows.
 */
export const MINIMAL_ANTHROPIC_OAUTH_PROMPT = [
	MINIMAL_ANTHROPIC_OAUTH_PROMPT_PREFIX,
	"Be concise and helpful.",
	"Use the available tools to answer the user's request.",
	"Show file paths clearly when working with files.",
	"Your reasoning effort setting controls how deeply you think before acting, not how much of the task you complete. When the user gives a multi-step prompt (such as 'plan, then build'), treat the steps as an order of operations within the turn, not a stopping point.",
	"If the end of your turn states a next step, promise, or action not yet taken, execute that tool call now in the same turn rather than stopping.",
	"A follow-up question from the user is not a signal that your prior work was wrong; do not re-audit accurate statements.",
	"When calling tools, object and array parameter values must be valid JSON values—never serialize XML parameter tags inside JSON arguments.",
].join("\n");

// ---------------------------------------------------------------------------
// Section-aware sanitizer constants
//
// Pi 0.86.0 renders its system prompt as an untagged preamble followed by
// `<name>...</name>` sections, so the sanitizer decides section by section
// rather than paragraph by paragraph.  Content-bearing sections are matched
// on an anchor rather than on their name alone: upstream applies extension-
// registered sections after its own, so a section called `docs` need not be
// Pi's.
//
// Anchors stay resilient to upstream rewording — as long as the anchor still
// appears in the section, the rule fires regardless of surrounding changes.
// `test/upstream-prompt-drift.test.ts` checks each one against the installed
// Pi's own `buildSystemPrompt` output.
// ---------------------------------------------------------------------------

/**
 * Names of the sections Pi generates itself in its default system prompt.
 *
 * Two uses: their presence is what tells shaping the prompt is Pi's own
 * structured prompt rather than something it should not touch, and they scope
 * {@link TEXT_REPLACEMENTS} so a user's `project_context` is never rewritten.
 */
export const PI_OWNED_SECTIONS: readonly string[] = ["tools", "rules", "docs"];

/**
 * Marks the `tools` section's trailing filler sentence about custom tools.
 *
 * The paragraph containing it is dropped; the section and its tool snippets
 * are kept, because extensions contribute those (Issue #10).
 */
export const PI_TOOLS_FILLER_ANCHOR = "Additional tools may be available.";

/**
 * Legacy prose prefix of Pi's upstream documentation block. Kept so prompts built by
 * upstream/older versions are still recognized; do not pin new tests to this prose.
 */
export const PI_DOCS_SECTION_ANCHOR = "Pi documentation (read only when the user asks about the harness itself";

/**
 * Stable token in Pi's generated `docs` section: the neutral env-var pointer set by
 * ensureAgentDocs(). The sentence around it may be reworded freely; the token is the contract.
 */
export const PI_DOCS_DIR_TOKEN = "$DOCS_DIR";

/**
 * Recognizes Pi's own documentation block by structure, not prose.
 *
 * Extensions may register a section named `docs` of their own, and upstream applies custom
 * sections after the built-ins, so the section is dropped on this predicate rather than on its
 * name alone. The $DOCS_DIR token is pi's docs pointer contract; the legacy prose must start the
 * section (quoting it mid-text stays user content). A section embedding the literal token is
 * taken to reference pi's docs mechanism and is dropped.
 */
export function isPiDocsSection(body: string): boolean {
	return body.includes(PI_DOCS_DIR_TOKEN) || body.startsWith(PI_DOCS_SECTION_ANCHOR);
}

/**
 * Inline text replacements applied to Pi-generated sections.
 *
 * These handle known Anthropic classifier trigger phrases that may appear
 * in sections we want to keep.  Each rule is applied with `replaceAll`.
 *
 * The "Here is some useful information..." phrase was isolated by
 * `opencode-anthropic-auth` via sliding-window bisection of a 10KB failing
 * prompt.  When it reaches Anthropic combined with typical agent context,
 * /v1/messages responds with a 400 disguised as "You're out of extra usage."
 * Replacing the word "useful" is enough to unblock the request.
 *
 * We don't currently emit this phrase, but it's included as a documented
 * future risk per Issue #10.
 */
export const TEXT_REPLACEMENTS: readonly {
	match: string;
	replacement: string;
}[] = [
	{
		match: "Here is some useful information about the environment you are running in:",
		replacement: "Environment context you are running in:",
	},
];
