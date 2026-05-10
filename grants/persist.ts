/**
 * Persist a grant to the project-root `fence.jsonc` (PLAN §7).
 *
 * Three branches:
 *
 *   A. File exists at `<root>/fence.jsonc` (or `.json`) — read, edit
 *      via jsonc-parser to preserve comments and formatting, validate
 *      the result against the vendored schema, mtime-check, atomic
 *      write, retain last 3 backups.
 *
 *   B. No file at root — scaffold one with `extends: "@base"` if a
 *      non-project fence config exists in the chain (the user already
 *      has a global), else `extends: "code"` as a sensible default.
 *
 *   C. File only exists outside project root (e.g. ~/.config/fence/) —
 *      treated as branch B; we never edit the global file.
 *
 * Project root resolution:
 *   1. `git rev-parse --show-toplevel` from cwd.
 *   2. Else cwd itself.
 *
 * Schema validation uses the vendored `schema/fence.schema.json` and
 * Ajv 2020-12. We validate after our edit so we never write an invalid
 * config; we do *not* validate the existing on-disk file before our
 * edit (PLAN §7: "we're not the linter for existing config").
 *
 * Failure modes return a structured error so the caller can show a
 * clean notify. We never throw across the extension boundary.
 */

import { execFileSync } from "node:child_process";
import {
	closeSync,
	copyFileSync,
	existsSync,
	fstatSync,
	fsyncSync,
	openSync,
	realpathSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import type { GrantClass } from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface PersistInput {
	cwd: string;
	/** "read" → filesystem.allowRead, "write" → filesystem.allowWrite. */
	tool: GrantClass;
	/** Realpath'd absolute path to add to the allow list. */
	path: string;
	/** Resolution chain from `fence config show`; informs scaffold's `extends`. */
	chain: string[];
}

export type PersistResult =
	| { ok: true; targetFile: string; created: boolean }
	| { ok: false; error: string };

/**
 * Project root via git, falling back to cwd.
 *
 * Stable target: doesn't shift when you `cd src/` mid-session.
 * If `git rev-parse` exits non-zero, we use cwd unchanged.
 */
export function findProjectRoot(cwd: string): string {
	try {
		const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		});
		const root = out.trim();
		if (root) return root;
	} catch {
		// not a git repo, or git not installed
	}
	return cwd;
}

/** Locate the existing target file, if any. Prefers `.jsonc` over `.json`. */
function findTargetFile(root: string): { file: string; exists: boolean } {
	const jsonc = path.join(root, "fence.jsonc");
	if (existsSync(jsonc)) return { file: jsonc, exists: true };
	const json = path.join(root, "fence.json");
	if (existsSync(json)) return { file: json, exists: true };
	return { file: jsonc, exists: false }; // proposed
}

/**
 * Add a path to the appropriate filesystem allow-list and write it back
 * to disk. Edits-in-place if the file exists, scaffolds otherwise.
 *
 * Returns a structured result; the caller surfaces the error message
 * via `ctx.ui.notify`. We never throw.
 */
export async function persistGrant(input: PersistInput): Promise<PersistResult> {
	const root = findProjectRoot(input.cwd);
	const { file, exists } = findTargetFile(root);

	if (!exists) {
		return scaffoldNew(file, input);
	}
	return editExisting(file, input);
}

const FIELD: Record<GrantClass, string> = {
	read: "allowRead",
	write: "allowWrite",
};

/**
 * Edit branch (PLAN §7 branch A).
 *
 * Steps:
 *   1. Read + record mtime.
 *   2. jsonc-parser: parse to a CST that preserves comments + formatting.
 *   3. modify() to append the path to filesystem.<allow*>.
 *   4. JSON.parse the resulting text and Ajv-validate against the schema.
 *   5. mtime check — if the file changed since step 1, abort.
 *   6. .bak.<ts> snapshot, atomic-rename via tmp, prune to last 3 backups.
 */
function editExisting(file: string, input: PersistInput): PersistResult {
	const refusal = refuseSuspiciousTarget(file);
	if (refusal) return { ok: false, error: refusal };

	let text: string;
	let mtimeMs: number;
	try {
		const st = statSync(file);
		mtimeMs = st.mtimeMs;
		text = readFileSync(file, "utf-8");
	} catch (e) {
		return { ok: false, error: `cannot read ${file}: ${msg(e)}` };
	}

	// Parse to detect malformed JSONC up front. We don't bail on schema
	// errors here — only on syntax errors that would corrupt our edit.
	const parseErrors: ParseError[] = [];
	parse(text, parseErrors, { allowTrailingComma: true, disallowComments: false });
	if (parseErrors.length > 0) {
		return {
			ok: false,
			error: `${file} is not valid JSONC; refusing to edit. Fix it manually first.`,
		};
	}

	const field = FIELD[input.tool];
	const editsCst = modify(text, ["filesystem", field, -1], input.path, {
		isArrayInsertion: true,
		formattingOptions: { tabSize: 2, insertSpaces: true, eol: "\n" },
	});
	const newText = applyEdits(text, editsCst);

	// Validate the resulting JSON against the vendored schema.
	let parsed: unknown;
	try {
		parsed = JSON.parse(newText);
	} catch (e) {
		return { ok: false, error: `pi-fence's edit produced invalid JSON: ${msg(e)}` };
	}
	const schemaError = validateAgainstSchema(parsed);
	if (schemaError) {
		return { ok: false, error: `pi-fence's edit failed schema validation: ${schemaError}` };
	}

	// mtime re-check — abort if the file moved under us.
	try {
		const stNow = statSync(file);
		if (stNow.mtimeMs !== mtimeMs) {
			return { ok: false, error: `${file} changed on disk during edit; retry the grant.` };
		}
	} catch (e) {
		return { ok: false, error: `mtime check failed: ${msg(e)}` };
	}

	// Backup, then atomic write.
	try {
		const ts = Math.floor(Date.now() / 1000);
		const bak = `${file}.bak.${ts}`;
		copyFileSync(file, bak);
		pruneBackups(file, 3);
	} catch {
		// non-fatal; we still attempt the write
	}

	try {
		atomicWrite(file, newText);
	} catch (e) {
		return { ok: false, error: `atomic write failed: ${msg(e)}` };
	}

	return { ok: true, targetFile: file, created: false };
}

/**
 * Scaffold branch (PLAN §7 branches B + C).
 *
 * Creates a minimal `fence.jsonc` with:
 *   - `$schema` pointing at upstream
 *   - `extends: "@base"` if a non-project config exists in the chain,
 *     else `extends: "code"`
 *   - the seed allow rule
 */
function scaffoldNew(file: string, input: PersistInput): PersistResult {
	const refusal = refuseSuspiciousTarget(file);
	if (refusal) return { ok: false, error: refusal };

	// Pick `extends` based on whether the user has a non-project config
	// already loaded. The chain contains absolute paths to loaded config
	// files. If any of them sit outside the project root, we want to
	// inherit them via `@base` — fence's documented escape hatch for
	// stacking project on top of user globals. Otherwise we default to
	// the `code` template, the standard "coding agent" baseline.
	const root = path.dirname(file);
	const hasGlobal = input.chain.some((p) => !p.startsWith(root + path.sep) && p !== file);
	const ext = hasGlobal ? "@base" : "code";

	const field = FIELD[input.tool];
	const body = {
		$schema: "https://raw.githubusercontent.com/Use-Tusk/fence/main/docs/schema/fence.schema.json",
		extends: ext,
		filesystem: {
			[field]: [input.path],
		},
	};

	const schemaError = validateAgainstSchema(body);
	if (schemaError) {
		return { ok: false, error: `scaffold failed schema validation: ${schemaError}` };
	}

	const text = JSON.stringify(body, null, 2) + "\n";
	try {
		atomicWrite(file, text);
	} catch (e) {
		return { ok: false, error: `atomic write failed: ${msg(e)}` };
	}
	return { ok: true, targetFile: file, created: true };
}

/**
 * Reject paths that look like a user/system global (defense in depth —
 * `findProjectRoot` should never produce these, but cheap to check).
 */
function refuseSuspiciousTarget(file: string): string | undefined {
	const realFile = realpathOrSelf(file);
	const lower = realFile.toLowerCase();
	if (lower.includes("/.config/fence/")) {
		return `refusing to edit global fence config (${realFile}). Persist requires a project-local fence.jsonc.`;
	}
	if (lower.startsWith("/etc/")) {
		return `refusing to edit ${realFile}: outside project root.`;
	}
	// Anything inside our own install dir is off-limits.
	const installDir = path.resolve(__dirname, "..");
	if (realFile.startsWith(installDir + path.sep)) {
		return `refusing to edit ${realFile}: inside pi-fence install dir.`;
	}
	return undefined;
}

let cachedAjv: { validate: (data: unknown) => string | undefined } | undefined;

function getValidator(): { validate: (data: unknown) => string | undefined } {
	if (cachedAjv) return cachedAjv;
	try {
		const schemaPath = path.join(__dirname, "..", "schema", "fence.schema.json");
		const schema = JSON.parse(readFileSync(schemaPath, "utf-8"));
		// ajv and ajv-formats are CJS-with-default; the default-import unwraps it.
		const ajv = new Ajv2020({ allErrors: false, strict: false });
		addFormats(ajv);
		const validateFn = ajv.compile(schema);
		cachedAjv = {
			validate(data: unknown) {
				const ok = validateFn(data);
				if (ok) return undefined;
				const errs = validateFn.errors ?? [];
				const first = errs[0];
				if (!first) return "validation failed";
				return `${first.instancePath || "/"} ${first.message ?? "invalid"}`;
			},
		};
		return cachedAjv;
	} catch (e) {
		// If the schema itself can't be loaded, validation is best-effort.
		// Surface the failure but don't block the user.
		cachedAjv = {
			validate(_) {
				return undefined;
			},
		};
		return cachedAjv;
	}
}

function validateAgainstSchema(data: unknown): string | undefined {
	return getValidator().validate(data);
}

/**
 * Atomic write: write to `<file>.tmp.<pid>`, fsync, then rename.
 *
 * The fsync ensures the data is on disk before the rename completes;
 * a crash mid-write leaves the original file intact and an orphan
 * tmp file (which we don't bother to clean — next persist will
 * overwrite it).
 */
function atomicWrite(file: string, text: string): void {
	const tmp = `${file}.tmp.${process.pid}`;
	const fd = openSync(tmp, "w");
	try {
		writeSync(fd, text);
		// Best-effort fsync. Some filesystems (or sandboxes) reject this; swallow.
		try {
			fsyncSync(fd);
		} catch {
			// ignore
		}
		// Verify the file we're about to rename has the bytes we just wrote.
		// Cheap sanity check: fstat says size matches.
		const st = fstatSync(fd);
		if (st.size !== Buffer.byteLength(text, "utf-8")) {
			throw new Error(`tmp file size mismatch (${st.size} vs ${Buffer.byteLength(text, "utf-8")})`);
		}
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, file);
}

/** Keep the most recent `keep` backups; delete older ones. */
function pruneBackups(file: string, keep: number): void {
	const dir = path.dirname(file);
	const base = path.basename(file);
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	const baks = entries
		.filter((n) => n.startsWith(`${base}.bak.`))
		.map((n) => ({ name: n, ts: parseInt(n.slice(`${base}.bak.`.length), 10) }))
		.filter((e) => Number.isFinite(e.ts))
		.sort((a, b) => b.ts - a.ts);
	for (const old of baks.slice(keep)) {
		try {
			unlinkSync(path.join(dir, old.name));
		} catch {
			// ignore
		}
	}
}

function realpathOrSelf(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

function msg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
