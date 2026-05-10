/**
 * Resolve the active fence policy by shelling out to `fence config show`.
 *
 * `fence config show` prints:
 *   - stdout: the fully resolved JSON config (with extends/templates merged)
 *   - stderr: human-readable chain like:
 *       Active config chain:
 *       project config: /path/to/fence.jsonc
 *       └── builtin template: code
 *
 * We parse both, augment the policy with our non-overridable mandatory
 * denies (PLAN §11), detect filesystem case-sensitivity, and cache the
 * result for the session. Callers refresh on session_start and on
 * `/fence reload`.
 */

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const execFile = promisify(execFileCb);

/** A subset of the fence schema we actually consume. Everything else is preserved as-is. */
export interface FenceFilesystem {
	defaultDenyRead?: boolean;
	allowRead?: string[];
	denyRead?: string[];
	allowWrite?: string[];
	denyWrite?: string[];
}

export interface FenceConfig {
	filesystem?: FenceFilesystem;
	[k: string]: unknown;
}

export interface ResolvedPolicy {
	/** Fence binary present and `fence config show` succeeded. */
	available: boolean;
	/** The merged config after our mandatory denies are appended. */
	resolved: FenceConfig;
	/** Files in the resolution chain (project config, user global, etc.). Empty if none. */
	chain: string[];
	/** First project config file in the chain, if any — points at the file the user should edit. */
	primarySource: string | undefined;
	/** True when the working directory's filesystem is case-insensitive (typical macOS APFS). */
	caseInsensitive: boolean;
	/** Working directory used to resolve relative patterns (realpath'd). */
	cwd: string;
	/** Home directory used to expand `~` in patterns (realpath'd). */
	home: string;
	/** Mandatory denyWrite paths we appended (PLAN §11). Tagged so decide.ts can identify them. */
	mandatoryDenyWrite: string[];
	/** True when the resolved config carries any user-defined filesystem rules. Drives footer state. */
	hasFsRules: boolean;
	/** Raw fence binary version string, when available. */
	fenceVersion?: string;
}

export interface ResolveOptions {
	/** Working directory. Defaults to `process.cwd()`. */
	cwd?: string;
	/** Override the fence binary name. Defaults to `"fence"` (looked up on PATH). */
	bin?: string;
	/** Subprocess timeout in ms. Defaults to 5000. */
	timeoutMs?: number;
}

/**
 * Run `fence config show` and produce a `ResolvedPolicy`.
 *
 * Returns `{ available: false }` (with empty fields) when the fence binary
 * is missing, errors out, or emits invalid JSON. Callers treat that as
 * fail-open per the symmetric-fail-open decision in PLAN §3.
 */
export async function resolveConfig(opts: ResolveOptions = {}): Promise<ResolvedPolicy> {
	const cwd = opts.cwd ?? process.cwd();
	const bin = opts.bin ?? "fence";
	const timeout = opts.timeoutMs ?? 5000;

	const home = realpathOrSelf(os.homedir());
	const cwdReal = realpathOrSelf(cwd);
	const caseInsensitive = detectCaseInsensitive(cwdReal);
	const mandatoryDenyWrite = buildMandatoryDenyWrite(home);

	const empty: ResolvedPolicy = {
		available: false,
		resolved: {},
		chain: [],
		primarySource: undefined,
		caseInsensitive,
		cwd: cwdReal,
		home,
		mandatoryDenyWrite,
		hasFsRules: false,
	};

	let stdout: string;
	let stderr: string;
	try {
		const r = await execFile(bin, ["config", "show"], { cwd: cwdReal, timeout, encoding: "utf-8" });
		stdout = r.stdout;
		stderr = r.stderr;
	} catch {
		return empty;
	}

	let parsed: FenceConfig;
	try {
		parsed = JSON.parse(stdout) as FenceConfig;
	} catch {
		return empty;
	}

	const chain = parseChain(stderr);
	const primarySource = chain.find((p) => p.endsWith(".jsonc") || p.endsWith(".json"));

	const hasFsRules = !!parsed.filesystem && Object.keys(parsed.filesystem).length > 0;

	// Append mandatory denies to denyWrite. denyWrite overrides allowWrite in
	// decide.ts, so this is enough to make them non-overridable on the FS layer.
	// Bash-side enforcement caveat is documented in PLAN §11.
	const fs0 = parsed.filesystem ?? {};
	const mergedDenyWrite = uniq([...(fs0.denyWrite ?? []), ...mandatoryDenyWrite]);
	const merged: FenceConfig = {
		...parsed,
		filesystem: { ...fs0, denyWrite: mergedDenyWrite },
	};

	return {
		available: true,
		resolved: merged,
		chain,
		primarySource,
		caseInsensitive,
		cwd: cwdReal,
		home,
		mandatoryDenyWrite,
		hasFsRules,
	};
}

/**
 * Parse `fence config show` stderr into a list of source paths.
 *
 * Format observed in fence v0.1.x:
 *   Active config chain:
 *   project config: /tmp/foo/fence.jsonc
 *   └── builtin template: code
 *   builtin default (no config loaded from /Users/.../fence.json)
 *
 * We only extract paths from `project config:` and `user config:` lines.
 * Built-in templates have no path. The "no config loaded" line is metadata,
 * not an actual source.
 */
function parseChain(stderr: string): string[] {
	const out: string[] = [];
	for (const lineRaw of stderr.split("\n")) {
		const line = lineRaw.trim();
		// Strip any tree-drawing prefix.
		const cleaned = line.replace(/^[└├│─\s]+/, "");
		const m = /^(?:project|user|local|global) config:\s*(.+)$/i.exec(cleaned);
		if (m && m[1]) out.push(m[1].trim());
	}
	return out;
}

/**
 * Mandatory deny-write paths (PLAN §11). These are non-overridable; the
 * resolver appends them to every loaded policy's `denyWrite`.
 *
 * We expand `~` here to absolute paths so the matcher can do simple
 * comparisons without re-running tilde expansion.
 */
function buildMandatoryDenyWrite(home: string): string[] {
	const j = (...p: string[]) => path.join(home, ...p);
	return [
		// Pi extensions auto-load TS at startup → arbitrary code execution.
		j(".pi/agent/extensions/**"),
		// Skills become part of the system prompt → prompt injection.
		j(".pi/agent/skills/**"),
		j(".agents/skills/**"),
		// Prompt templates same effect as skills.
		j(".pi/agent/prompts/**"),
		// Editing the global fence config silently broadens policy machine-wide.
		j(".config/fence/**"),
		// Audit log integrity (covers rotated files via `*` suffix).
		j(".pi/agent/pi-fence.log"),
		j(".pi/agent/pi-fence.log.*"),
	];
}

/**
 * Detect a case-insensitive filesystem at `cwd` by stat'ing both the
 * lowercased and uppercased cwd path and comparing inodes.
 *
 * Falls back to a platform default when the probe is inconclusive (e.g.
 * cwd has no alphabetic characters, stat fails on the uppercase variant).
 * Tracks PLAN §3 decision: auto-detected, default-true on macOS APFS.
 */
function detectCaseInsensitive(cwd: string): boolean {
	const lower = cwd.toLowerCase();
	const upper = cwd.toUpperCase();
	if (lower === upper) {
		// No alpha characters to vary; default by platform.
		return process.platform === "darwin" || process.platform === "win32";
	}
	try {
		const a = statSync(lower);
		const b = statSync(upper);
		if (a.ino === b.ino && a.dev === b.dev) return true;
		return false;
	} catch {
		return process.platform === "darwin" || process.platform === "win32";
	}
}

/** Realpath if the path exists, otherwise return the input unchanged. */
function realpathOrSelf(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

function uniq<T>(arr: T[]): T[] {
	const seen = new Set<T>();
	const out: T[] = [];
	for (const v of arr) {
		if (!seen.has(v)) {
			seen.add(v);
			out.push(v);
		}
	}
	return out;
}
