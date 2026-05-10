/**
 * Path canonicalization and glob matching for the FS-policy layer.
 *
 * Two responsibilities:
 *
 * 1. `canonicalize(rawPath, cwd)` — turn a user/LLM-supplied path into an
 *    absolute, symlink-resolved path so the matcher can't be fooled by
 *    `ln -s ~/.ssh ./innocent` or `..` traversals. We realpath the
 *    deepest existing ancestor (so `write("./new-file")` still works
 *    when `new-file` doesn't exist yet).
 *
 * 2. `matchesAny(absPath, patterns, opts)` — picomatch wrapper that
 *    expands `~` and `.`/`./` against the cached realpath'd home and cwd,
 *    handles directory patterns recursively (listing `/tmp` grants access
 *    to everything under it), and respects the auto-detected case
 *    sensitivity. Brace expansion is disabled (PLAN §3) — fence's Go
 *    matcher doesn't support braces; allowing them on the Pi side would
 *    create silent layer disagreement.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import picomatch from "picomatch";

/**
 * Cache of realpath'd literal prefixes. Patterns repeat a lot across calls
 * (the same `allowRead` list is checked on every tool_call), and realpath
 * is a syscall — worth caching for the session.
 */
const prefixCache = new Map<string, string>();

/**
 * Resolve `rawPath` to an absolute, symlink-followed path.
 *
 * Algorithm (matches PLAN §5 step 2):
 *   1. `path.resolve(cwd, rawPath)` to make it absolute.
 *   2. Walk up from the leaf until we find an ancestor that exists.
 *   3. realpath that ancestor and re-append the missing tail.
 *
 * This handles writes to not-yet-existent files without spuriously
 * succeeding for symlinks deep in the path. If realpath fails entirely
 * (e.g. permission denied even on /), fall back to the lexically
 * resolved path — better to enforce on the un-canonicalized path than
 * to crash.
 */
export function canonicalize(rawPath: string, cwd: string): string {
	const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
	const tail: string[] = [];
	let cur = abs;
	while (true) {
		try {
			const real = fs.realpathSync(cur);
			return tail.length === 0 ? real : path.join(real, ...tail.reverse());
		} catch {
			const parent = path.dirname(cur);
			if (parent === cur) return abs; // hit filesystem root, give up
			tail.push(path.basename(cur));
			cur = parent;
		}
	}
}

export interface MatchOptions {
	/** Realpath'd cwd; used to expand `.` and `./` patterns. */
	cwd: string;
	/** Realpath'd home; used to expand `~` patterns. */
	home: string;
	/** Whether the underlying filesystem is case-insensitive. */
	caseInsensitive: boolean;
}

/**
 * Test whether an absolute, canonicalized path matches any pattern in the
 * list under the given options.
 *
 * Each pattern is normalized (tilde, dot, relative→absolute) and then
 * tested with picomatch. To honor the convention that listing a directory
 * grants access to its contents, we additionally test `<pattern>/**` for
 * directory-shaped patterns (no glob metacharacters past the basename).
 */
export function matchesAny(absPath: string, patterns: string[] | undefined, opts: MatchOptions): MatchResult {
	if (!patterns || patterns.length === 0) return { matched: false, pattern: undefined };
	const picoOpts: picomatch.PicomatchOptions = {
		dot: true,
		nocase: opts.caseInsensitive,
		strictSlashes: true,
		nobrace: true,
	};
	for (const raw of patterns) {
		const normalized = normalizePattern(raw, opts);
		if (matchOne(absPath, normalized, picoOpts)) return { matched: true, pattern: raw };
	}
	return { matched: false, pattern: undefined };
}

export interface MatchResult {
	matched: boolean;
	/** The original (un-normalized) pattern that matched, for logging. */
	pattern: string | undefined;
}

/**
 * Test a single normalized pattern against a path.
 *
 * Three-way test, in order of likelihood:
 *   1. Exact string equality (e.g. pattern `/tmp/foo`, path `/tmp/foo`).
 *   2. Direct picomatch (handles `**`, `*`, character classes).
 *   3. `<pattern>/**` to grant access to a listed directory's contents.
 */
function matchOne(absPath: string, pattern: string, opts: picomatch.PicomatchOptions): boolean {
	if (opts.nocase) {
		if (absPath.toLowerCase() === pattern.toLowerCase()) return true;
	} else if (absPath === pattern) {
		return true;
	}
	if (picomatch.isMatch(absPath, pattern, opts)) return true;
	// Grant a listed directory recursive access without forcing users to write `dir/**`.
	// Skip this branch when the pattern already ends in `/**` or contains a glob — the
	// direct test above already handled those.
	if (!hasGlobChars(pattern) && picomatch.isMatch(absPath, joinSlash(pattern, "**"), opts)) return true;
	return false;
}

/**
 * Expand `~` and `.`/`./` and resolve relative non-glob patterns against `cwd`.
 *
 * Globs are left in place (e.g. `**\/.env` stays as-is so it matches anywhere).
 * Tilde expansion happens before any glob processing so the home path itself
 * can't contain glob metacharacters by accident.
 *
 * After expansion we realpath the literal *prefix* (everything before the
 * first glob metacharacter). This is necessary on platforms where common
 * paths are symlinks — e.g. macOS resolves `/tmp` to `/private/tmp`. Without
 * this, an `allowWrite: ["/tmp"]` rule would never match a canonicalized
 * `/private/tmp/foo` path.
 *
 * Patterns starting with `**` (intended to match anywhere) skip the
 * prefix-realpath step since they have no anchored prefix.
 */
function normalizePattern(raw: string, opts: MatchOptions): string {
	let p = raw;
	if (p === "~") p = opts.home;
	else if (p.startsWith("~/")) p = path.join(opts.home, p.slice(2));
	else if (p === "." || p === "./") p = opts.cwd;
	else if (p.startsWith("./")) p = path.join(opts.cwd, p.slice(2));
	else if (!path.isAbsolute(p) && !p.startsWith("**")) p = path.join(opts.cwd, p);

	if (p.startsWith("**")) return p;
	return realpathLiteralPrefix(p);
}

/**
 * Walk back from the first glob metacharacter, find the longest existing
 * ancestor, realpath it, and re-join the trailing portion.
 *
 * Pure-literal patterns (no glob chars) are realpath'd whole when they
 * exist — this is what makes `/tmp` equivalent to `/private/tmp` on macOS.
 */
function realpathLiteralPrefix(pattern: string): string {
	const cached = prefixCache.get(pattern);
	if (cached !== undefined) return cached;

	const firstGlob = pattern.search(/[*?\[\]]/);
	let head: string;
	let tail: string;
	if (firstGlob < 0) {
		head = pattern;
		tail = "";
	} else {
		// Walk back to the previous slash so we don't split mid-segment
		// (e.g. `/tmp/foo*.txt` → head=`/tmp`, tail=`foo*.txt`).
		const lastSlash = pattern.lastIndexOf("/", firstGlob);
		if (lastSlash <= 0) {
			prefixCache.set(pattern, pattern);
			return pattern;
		}
		head = pattern.slice(0, lastSlash);
		tail = pattern.slice(lastSlash + 1);
	}

	let realHead = head;
	try {
		realHead = fs.realpathSync(head);
	} catch {
		// Path doesn't exist; leave as-is. The matcher will simply not match
		// against this pattern, which is the correct behavior (pattern names
		// a path that doesn't exist on this system).
	}
	const joined = tail ? `${realHead}/${tail}` : realHead;
	prefixCache.set(pattern, joined);
	return joined;
}

/** Test-only: clear the prefix cache. Production code never needs this. */
export function _resetPrefixCacheForTests(): void {
	prefixCache.clear();
}

function hasGlobChars(s: string): boolean {
	return /[*?\[\]]/.test(s);
}

/** Join two path-ish segments with a forward slash, avoiding doubled separators. */
function joinSlash(a: string, b: string): string {
	if (a.endsWith("/")) return a + b;
	return a + "/" + b;
}
