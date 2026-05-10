/**
 * Pure decision function for the FS-policy layer.
 *
 * Given a tool name, an absolute canonicalized path, and a resolved
 * policy, return either `{ allow: true }` or a structured block decision.
 * Block decisions carry enough context for the structured payload sent
 * back to the LLM (PLAN §6).
 *
 * Rules (PLAN §5 step 3):
 *
 *   Read tools (read, grep, find, ls):
 *     - if matchesAny(denyRead) → block (deny overrides allow)
 *     - else if defaultDenyRead && !matchesAny(allowRead) → block
 *     - else → allow
 *
 *   Write tools (write, edit):
 *     - if matchesAny(denyWrite) → block
 *     - else if !matchesAny(allowWrite) → block (writes are default-deny)
 *     - else → allow
 *
 * Mandatory denyWrite paths from PLAN §11 are appended to denyWrite by
 * the resolver, so they're caught here without special-casing — except
 * that we tag the rule name as `pi-fence.mandatoryDenyWrite` when the
 * matched pattern came from the mandatory list, to make the structured
 * block message accurate and to signal to the grant flow that this
 * deny is non-overridable.
 */

import { matchesAny } from "./match.js";
import type { ResolvedPolicy } from "./resolve.js";

export type ReadTool = "read" | "grep" | "find" | "ls";
export type WriteTool = "write" | "edit";
export type FsTool = ReadTool | WriteTool;

const READ_TOOLS = new Set<string>(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set<string>(["write", "edit"]);

export function isFsTool(name: string): name is FsTool {
	return READ_TOOLS.has(name) || WRITE_TOOLS.has(name);
}

export function isWriteTool(name: string): name is WriteTool {
	return WRITE_TOOLS.has(name);
}

export type Decision =
	| { allow: true }
	| {
			allow: false;
			rule: string;
			pattern: string | undefined;
			policySource: string | undefined;
			mandatory: boolean;
	  };

export function decide(toolName: FsTool, absPath: string, policy: ResolvedPolicy): Decision {
	const fs = policy.resolved.filesystem ?? {};
	const opts = { cwd: policy.cwd, home: policy.home, caseInsensitive: policy.caseInsensitive };

	if (isWriteTool(toolName)) {
		const denied = matchesAny(absPath, fs.denyWrite, opts);
		if (denied.matched) {
			const mandatory = isMandatoryPattern(denied.pattern, policy.mandatoryDenyWrite);
			return {
				allow: false,
				rule: mandatory ? "pi-fence.mandatoryDenyWrite" : "filesystem.denyWrite",
				pattern: denied.pattern,
				policySource: mandatory ? "<pi-fence built-in>" : policy.primarySource,
				mandatory,
			};
		}
		const allowed = matchesAny(absPath, fs.allowWrite, opts);
		if (!allowed.matched) {
			return {
				allow: false,
				rule: "filesystem.allowWrite",
				pattern: undefined,
				policySource: policy.primarySource,
				mandatory: false,
			};
		}
		return { allow: true };
	}

	// Read tools.
	const denied = matchesAny(absPath, fs.denyRead, opts);
	if (denied.matched) {
		return {
			allow: false,
			rule: "filesystem.denyRead",
			pattern: denied.pattern,
			policySource: policy.primarySource,
			mandatory: false,
		};
	}
	if (fs.defaultDenyRead) {
		const allowed = matchesAny(absPath, fs.allowRead, opts);
		if (!allowed.matched) {
			return {
				allow: false,
				rule: "filesystem.defaultDenyRead",
				pattern: undefined,
				policySource: policy.primarySource,
				mandatory: false,
			};
		}
	}
	return { allow: true };
}

/**
 * Is this the pattern that matched one of our injected mandatory denies?
 * Compared by string equality; the resolver inserts mandatory entries
 * verbatim into denyWrite, and matchesAny returns the original pattern.
 */
function isMandatoryPattern(pattern: string | undefined, mandatory: string[]): boolean {
	if (!pattern) return false;
	return mandatory.includes(pattern);
}

/**
 * Format a Decision as the structured block payload defined in PLAN §6.
 *
 * Returns a `reason` string suitable for the `tool_call` event result.
 * The leading human prefix means terse error rendering still makes
 * sense; the JSON body lets the LLM self-correct or surface a clean
 * ask to the user.
 */
export function formatBlockReason(toolName: FsTool, absPath: string, decision: Extract<Decision, { allow: false }>): string {
	const body = {
		tool: toolName,
		path: absPath,
		matched_rule: decision.rule,
		matched_pattern: decision.pattern ?? null,
		policy_source: decision.policySource ?? null,
		suggestion: decision.mandatory
			? "This path is on pi-fence's non-overridable deny list (writing here would compromise future Pi sessions). It cannot be granted via /fence or fence.jsonc. Find another path or ask the user to perform this write themselves."
			: "If this access is legitimate, ask the user to grant it. They can use /fence or add the path to filesystem." +
				(isWriteTool(toolName) ? "allowWrite" : "allowRead") +
				" in fence.jsonc.",
	};
	return `pi-fence: blocked\n${JSON.stringify(body, null, 2)}`;
}
