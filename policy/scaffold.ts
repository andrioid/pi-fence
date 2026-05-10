/**
 * Project-local `fence.jsonc` scaffolding.
 *
 * This module owns "does this project need a scaffold?" + "write the
 * starter template to disk." It deliberately does *not* own the
 * decision to prompt the user; that lives in `index.ts` so it can be
 * coordinated with the rest of the session_start sequence.
 *
 * Scaffolding rules (PLAN §"Project scaffolding"):
 *
 *   1. Only scaffold when there is no project-scoped fence config in
 *      the resolved chain. A `~/.config/fence/fence.json` (user global)
 *      does NOT count — pi-fence still scaffolds.
 *
 *   2. Project root is `git rev-parse --show-toplevel`, falling back to
 *      cwd. We never scaffold above a non-git cwd (avoids dropping a
 *      file in `/tmp` or similar transient working directories).
 *
 *   3. Always atomic-write through a tmp + rename. If the file
 *      materializes between detection and write (race with the user
 *      running `fence config init` in another terminal), our open()
 *      with O_EXCL on the tmp path still succeeds, but the rename
 *      would clobber. We accept that race — last writer wins, and the
 *      user will get either pi-fence's template or fence's stub, not
 *      a corrupted merge.
 *
 *   4. The scaffold is best-effort — if the write fails (read-only fs,
 *      permission, etc.), we surface a structured error and the caller
 *      decides whether to notify or proceed silently.
 */

import {
	closeSync,
	existsSync,
	fsyncSync,
	openSync,
	renameSync,
	writeSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProjectRoot } from "../grants/persist.js";
import { STARTER_TEMPLATE } from "./starter-template.js";

export interface ScaffoldDecision {
	/** True when the working directory currently has no project-scoped fence config. */
	needed: boolean;
	/** Where pi-fence would write the file (only set when `needed === true`). */
	targetFile?: string;
	/** Project root used to compute targetFile. */
	projectRoot: string;
	/** Reason for decision, for logging/debugging. Stable enough to assert against in tests. */
	reason:
		| "has-project-config"
		| "non-git-cwd-not-scaffolding"
		| "ready-to-scaffold";
	/** The chain entry that satisfied the project-config check, if any. */
	matchedConfig?: string;
}

export interface ScaffoldResult {
	ok: boolean;
	targetFile: string;
	error?: string;
}

/**
 * Decide whether scaffolding is needed for the current cwd given the
 * resolved chain returned by `fence config show`.
 *
 * "Project-scoped" is defined positively (anywhere inside cwd's parent
 * chain) AND negatively (not inside the well-known user/global config
 * dirs). The negative check is belt-and-braces: fence's chain output
 * already labels `user config:` differently from `project config:`,
 * but `parseChain` in `policy/resolve.ts` collapses them into a flat
 * list, so we re-derive the distinction here from the path itself.
 */
export function decideScaffold(opts: {
	cwd: string;
	chain: string[];
	home?: string;
}): ScaffoldDecision {
	const home = opts.home ?? os.homedir();
	const projectRoot = findProjectRoot(opts.cwd);

	// Refuse to scaffold when cwd isn't anchored in a git repo. The
	// fallback (cwd = projectRoot) for non-git cwds risks dropping a
	// fence.jsonc in /tmp, $HOME, or wherever the user happened to be.
	// We require git as the explicit "this is a project" signal.
	if (projectRoot === opts.cwd && !isGitRepo(opts.cwd)) {
		return { needed: false, projectRoot, reason: "non-git-cwd-not-scaffolding" };
	}

	const wellKnownGlobalRoots = [
		path.join(home, ".config", "fence"),
		path.join(home, "Library", "Application Support", "fence"),
	];

	const matched = opts.chain.find((entry) => isProjectScoped(entry, wellKnownGlobalRoots));
	if (matched) {
		return {
			needed: false,
			projectRoot,
			reason: "has-project-config",
			matchedConfig: matched,
		};
	}

	const targetFile = path.join(projectRoot, "fence.jsonc");
	return { needed: true, projectRoot, targetFile, reason: "ready-to-scaffold" };
}

/**
 * Atomic-write the starter template to `targetFile`. The caller is
 * responsible for confirming (via `decideScaffold`) that the file
 * doesn't already exist; if it does, we still refuse to clobber.
 */
export function scaffoldStarterConfig(targetFile: string): ScaffoldResult {
	if (existsSync(targetFile)) {
		// Defense in depth — the caller should have already checked.
		return { ok: false, targetFile, error: `${targetFile} already exists; refusing to overwrite.` };
	}

	const tmp = `${targetFile}.tmp.${process.pid}`;
	let fd: number;
	try {
		// O_EXCL on the tmp path so a concurrent scaffold attempt can't
		// silently swap files mid-write. Subsequent atomic rename targets
		// the *real* path, which clobbers — accepted race.
		fd = openSync(tmp, "wx");
	} catch (e) {
		return { ok: false, targetFile, error: `cannot create tmp file: ${msg(e)}` };
	}

	try {
		writeSync(fd, STARTER_TEMPLATE);
		try {
			fsyncSync(fd);
		} catch {
			// fsync can EINVAL on some sandboxes/fs; ignore — we still rename.
		}
	} catch (e) {
		try {
			closeSync(fd);
		} catch {
			// ignore
		}
		return { ok: false, targetFile, error: `write failed: ${msg(e)}` };
	}

	try {
		closeSync(fd);
	} catch {
		// ignore
	}

	try {
		renameSync(tmp, targetFile);
	} catch (e) {
		return { ok: false, targetFile, error: `rename failed: ${msg(e)}` };
	}

	return { ok: true, targetFile };
}

/**
 * True when `entry` looks like a project-level config — i.e. anywhere
 * in the filesystem *except* the well-known user/global fence dirs.
 *
 * We keep this loose on purpose: fence resolves `fence.jsonc` from cwd
 * upward to the filesystem root, so a config in any ancestor counts
 * as "project-scoped" (it's intentional inheritance the user set up).
 */
function isProjectScoped(entry: string, wellKnownGlobalRoots: string[]): boolean {
	const normalized = path.resolve(entry);
	for (const root of wellKnownGlobalRoots) {
		if (normalized === root) return false;
		if (normalized.startsWith(root + path.sep)) return false;
	}
	// Legacy single-file global at ~/.fence.jsonc / ~/.fence.json.
	const home = os.homedir();
	if (normalized === path.join(home, ".fence.jsonc")) return false;
	if (normalized === path.join(home, ".fence.json")) return false;
	return true;
}

/** Cheap "is this a git repo?" probe via the presence of a `.git` entry up the tree. */
function isGitRepo(cwd: string): boolean {
	let dir = cwd;
	const parsed = path.parse(dir);
	while (true) {
		if (existsSync(path.join(dir, ".git"))) return true;
		if (dir === parsed.root) return false;
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

function msg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
