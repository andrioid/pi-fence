/**
 * One-shot footgun lint (PLAN §10).
 *
 * Runs once per session, after `resolveConfig`. Probes the resolved
 * policy with canary paths and warns on common mis-configurations.
 * Never blocks. Each warning fires once per session via `ctx.ui.notify`
 * at "warning" level.
 *
 * Categories:
 *   - cwd canaries: cwd === $HOME, allowRead matches secret-shaped paths
 *   - allowWrite over system files
 *   - top-level `**` patterns (matches everything)
 *   - brace expansion (picomatch supports it, fence's Go matcher doesn't —
 *     silent layer disagreement otherwise; PLAN §3)
 *   - bare `**` segments without slashes (likely a typo for `*`)
 */

import * as os from "node:os";
import * as path from "node:path";
import { canonicalize, matchesAny } from "./match.js";
import type { ResolvedPolicy } from "./resolve.js";

export interface LintWarning {
	id: string;
	message: string;
}

/**
 * Compute lint warnings for the given resolved policy. Returns a list
 * the caller can hand to `ctx.ui.notify`. Pure; doesn't touch the UI.
 */
export function lintPolicy(policy: ResolvedPolicy): LintWarning[] {
	const out: LintWarning[] = [];
	if (!policy.available) return out; // nothing to lint

	const fs = policy.resolved.filesystem ?? {};
	const matchOpts = { cwd: policy.cwd, home: policy.home, caseInsensitive: policy.caseInsensitive };

	// 1. cwd === $HOME — running pi from $HOME means everything under home looks
	//    like "the project" to fence's relative-pattern resolver. Almost never
	//    what the user wants.
	if (path.resolve(policy.cwd) === path.resolve(os.homedir())) {
		out.push({
			id: "cwd-is-home",
			message:
				"pi-fence: working directory is your $HOME. Fence policies that use `.` will be very permissive — consider running pi from a project subdirectory.",
		});
	}

	// 2. allowRead matches a secret canary → over-broad allow rule.
	const readCanaries = [
		path.join(policy.home, ".ssh/id_rsa"),
		path.join(policy.home, ".aws/credentials"),
		path.join(policy.home, ".bash_history"),
		"/etc/passwd",
		"/etc/shadow",
	];
	for (const canary of readCanaries) {
		// Canonicalize the canary so platforms with symlinked common paths
		// (e.g. /etc → /private/etc on macOS) compare apples to apples with
		// the realpath'd pattern prefixes inside matchesAny.
		const canonical = canonicalize(canary, policy.cwd);
		if (matchesAny(canonical, fs.allowRead, matchOpts).matched) {
			out.push({
				id: `allow-read-canary:${canary}`,
				message: `pi-fence: filesystem.allowRead matches a sensitive path (${canary}). Tighten the rule.`,
			});
		}
	}

	// 3. allowWrite matches a system-config canary.
	const writeCanaries = [
		"/etc/hosts",
		"/etc/passwd",
		path.join(policy.home, ".bashrc"),
		path.join(policy.home, ".zshrc"),
		path.join(policy.home, ".profile"),
	];
	for (const canary of writeCanaries) {
		const canonical = canonicalize(canary, policy.cwd);
		if (matchesAny(canonical, fs.allowWrite, matchOpts).matched) {
			out.push({
				id: `allow-write-canary:${canary}`,
				message: `pi-fence: filesystem.allowWrite matches a system-config path (${canary}). Tighten the rule.`,
			});
		}
	}

	// 4. Top-level `**` patterns — match everything; almost certainly a bug.
	for (const [field, list] of [
		["allowRead", fs.allowRead],
		["allowWrite", fs.allowWrite],
	] as const) {
		if (list?.some((p) => p === "**" || p === "**/*")) {
			out.push({
				id: `top-level-glob:${field}`,
				message: `pi-fence: filesystem.${field} contains a top-level "**" pattern that matches every file. Likely a configuration mistake.`,
			});
		}
	}

	// 5. Brace expansion — picomatch supports {a,b}, fence's Go matcher does
	//    not (PLAN §3 + §10). Without this warning the user thinks they've
	//    denied three paths but only the Pi-tool layer is actually denying
	//    them; bash sees no rule.
	for (const [field, list] of [
		["allowRead", fs.allowRead],
		["denyRead", fs.denyRead],
		["allowWrite", fs.allowWrite],
		["denyWrite", fs.denyWrite],
	] as const) {
		for (const pat of list ?? []) {
			if (hasBraceExpansion(pat)) {
				out.push({
					id: `brace-pattern:${field}:${pat}`,
					message: `pi-fence: filesystem.${field} contains brace expansion (${pat}). Fence's bash-side matcher does not expand braces; only the Pi-tool layer would enforce this. Expand to separate entries.`,
				});
			}
			if (hasBareDoubleStarSegment(pat)) {
				out.push({
					id: `suspicious-glob:${field}:${pat}`,
					message: `pi-fence: filesystem.${field} pattern "${pat}" contains a "**" segment that isn't between slashes. Often a typo for "*".`,
				});
			}
		}
	}

	return out;
}

/** Does the pattern contain `{a,b}` style brace alternation? (Escaped `\{` is ignored.) */
function hasBraceExpansion(pat: string): boolean {
	// Cheap heuristic: an unescaped `{` followed by an unescaped `,` followed by `}`.
	// We don't need to be perfect — false positives are warnings, not blocks.
	let depth = 0;
	let sawComma = false;
	for (let i = 0; i < pat.length; i++) {
		const c = pat[i];
		const prev = i > 0 ? pat[i - 1] : "";
		if (prev === "\\") continue;
		if (c === "{") {
			depth++;
			sawComma = false;
		} else if (c === "}") {
			if (depth > 0 && sawComma) return true;
			if (depth > 0) depth--;
		} else if (c === "," && depth > 0) {
			sawComma = true;
		}
	}
	return false;
}

/**
 * `**` only carries its glob meaning when bracketed by slashes (or at
 * pattern boundaries). `foo**bar` is just `foo*bar` to most matchers
 * and is almost always a typo.
 */
function hasBareDoubleStarSegment(pat: string): boolean {
	// Search for `**` that has a non-slash neighbor on at least one side
	// and isn't at a pattern boundary.
	const idx = pat.indexOf("**");
	if (idx < 0) return false;
	const before = idx === 0 ? "/" : pat[idx - 1];
	const afterIdx = idx + 2;
	const after = afterIdx >= pat.length ? "/" : pat[afterIdx];
	return (before !== "/" && before !== undefined) || (after !== "/" && after !== undefined);
}
