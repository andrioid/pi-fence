/**
 * Interactive grant prompt (PLAN §8 — "Grant flow on block").
 *
 * Shown on a tool_call block when:
 *   - `ctx.hasUI === true` (no prompts in headless mode), and
 *   - the deny is not from the mandatory list (those are non-overridable).
 *
 * Mandatory safety properties from PLAN §3 + §8, all enforced here:
 *
 *   1. Default-focused option is `[d] deny`. A user who reflexively
 *      hits Enter denies the access. Intentional friction.
 *   2. Resolved (realpath) path is shown first; the requested path is
 *      shown as secondary. Defends against an agent that does
 *      `ln -s ~/.ssh ./innocent` then `read("./innocent/id_rsa")`.
 *   3. 500 ms anti-fatfinger delay before any keypress is accepted.
 *      We achieve this by registering an `onTerminalInput` consumer
 *      that swallows all input for 500ms, *then* opening the dialog.
 *      Anything the user typed during that window is dropped instead
 *      of being delivered to the select.
 *   4. `[p] persist` requires a second confirmation. After picking
 *      persist, we show a separate confirm dialog. The actual write
 *      to disk happens only on explicit `y`.
 */

import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { FsTool } from "../policy/decide.js";

export type PromptChoice = "once" | "session" | "persist" | "deny";

export interface PromptInput {
	tool: FsTool;
	/** Path the LLM passed in (un-canonicalized). */
	requestedPath: string;
	/** realpath'd absolute path. Shown first. */
	realPath: string;
	/** Rule that fired (e.g. `filesystem.defaultDenyRead`). */
	rule: string;
}

const ANTI_FATFINGER_MS = 500;

/**
 * Show the grant prompt, return the user's choice.
 *
 * Does *not* execute the grant — caller (index.ts) wires the choice
 * into the grant store, audit log, and (for persist) the disk-edit
 * code in `grants/persist.ts`.
 */
export async function promptForGrant(ctx: ExtensionContext, input: PromptInput): Promise<PromptChoice> {
	if (!ctx.hasUI) return "deny"; // headless: no prompts, deny is final (PLAN §3)

	await drainInputFor(ctx, ANTI_FATFINGER_MS);

	const title = `pi-fence: ${input.tool} denied`;

	// We render the body lines as the option labels' descriptive prefix.
	// `select` doesn't have a separate description field, so we fold the
	// path/tool/rule into the title via a leading notify? No — notify is
	// transient. Use the option labels themselves to carry the path on
	// the first line, then four real options.
	//
	// In practice ctx.ui.select shows just the title + options. We jam
	// the salient details into the title.
	const titleWithDetails =
		`${title}\n` +
		`  path:      ${input.realPath}\n` +
		(input.realPath !== input.requestedPath ? `  requested: ${input.requestedPath}\n` : "") +
		`  rule:      ${input.rule}`;

	// Order matters: deny is FIRST so it's the default-focused option (PLAN §8).
	const labels = [
		"[d] deny",
		"[a] allow once",
		"[s] allow for this session",
		"[p] persist to fence.jsonc",
	] as const;

	const choice = await ctx.ui.select(titleWithDetails, labels as unknown as string[]);
	if (choice === undefined) return "deny"; // dialog dismissed → deny
	if (choice === labels[0]) return "deny";
	if (choice === labels[1]) return "once";
	if (choice === labels[2]) return "session";

	// Persist needs a second confirmation step. The first selection just
	// expresses intent; the second is the irrevocable disk-write commit.
	const confirmed = await ctx.ui.confirm(
		"pi-fence: persist to fence.jsonc?",
		`This will modify your project's fence.jsonc to permanently allow this path.\n\n  ${input.realPath}\n\nProceed?`,
	);
	if (!confirmed) return "deny";
	return "persist";
}

/**
 * Show a batched prompt when the rate limiter has tripped (PLAN §8 —
 * "Rate-limiting prompts"). Three-way choice: allow individually, allow
 * all once, deny all. Returns the choice; caller sets the per-turn
 * mode flag based on the result.
 */
export async function promptForBatch(
	ctx: ExtensionContext,
	deniedCount: number,
): Promise<"individual" | "allow-all-once" | "deny-all"> {
	if (!ctx.hasUI) return "deny-all";
	await drainInputFor(ctx, ANTI_FATFINGER_MS);

	const labels = [
		"[d] deny all (recommended)",
		"[i] keep prompting individually",
		"[a] allow all remaining for this turn",
	] as const;
	const choice = await ctx.ui.select(
		`pi-fence: ${deniedCount} denials this turn — agent appears to be probing. How do you want to handle the rest?`,
		labels as unknown as string[],
	);
	if (choice === labels[1]) return "individual";
	if (choice === labels[2]) return "allow-all-once";
	return "deny-all";
}

/**
 * Drain raw terminal input for `ms` milliseconds before resolving.
 *
 * `onTerminalInput` is interactive-only. In RPC/print modes the
 * registration is a no-op (or absent), but those modes also have
 * `hasUI === false`, so we never reach here.
 *
 * The handler returns `{ consume: true }` so swallowed input is *not*
 * forwarded to whatever the next focused component is. This is the
 * essential property: we drop keys that were buffered before the
 * prompt opened.
 */
function drainInputFor(ctx: ExtensionContext, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = ctx.ui.onTerminalInput((_data) => {
			return { consume: true };
		});
		setTimeout(() => {
			unsubscribe();
			resolve();
		}, ms);
	});
}
