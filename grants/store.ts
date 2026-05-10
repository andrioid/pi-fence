/**
 * Session-scoped grants (PLAN §8).
 *
 * In-memory map of grants the user has chosen to apply for the rest of
 * the session. Persisted via `pi.appendEntry("pi-fence-grant", ...)` so
 * they survive fork/resume; cleared on `/new`.
 *
 * Two grant classes — "read" (covers read/grep/find/ls) and "write"
 * (covers write/edit). PLAN §8: "A grant is keyed by `{ tool: 'read' |
 * 'write', path: <realpath> }`. Grants match exactly (no globs)."
 *
 * "Allow once" grants are NOT stored here; they bypass the prompt for
 * the immediate retry only. "Persist" grants ARE recorded here too
 * (in addition to being written to fence.jsonc) so that a session
 * audit trail exists even after the persistence target moves.
 *
 * The store is *not* responsible for calling `pi.appendEntry`. The
 * caller (index.ts) does that after `record()`. This keeps the store
 * pure-data and easy to unit-test.
 */

import type { FsTool } from "../policy/decide.js";

/** Class a tool falls into for grant purposes. read, grep, find, ls → "read"; write, edit → "write". */
export type GrantClass = "read" | "write";

export type GrantKind = "session" | "persist";

export interface Grant {
	tool: GrantClass;
	/** Canonicalized (realpath'd) absolute path. */
	path: string;
	kind: GrantKind;
	/** ISO timestamp the grant was created. */
	ts: string;
}

export function grantClass(tool: FsTool): GrantClass {
	if (tool === "write" || tool === "edit") return "write";
	return "read";
}

export class GrantStore {
	private grants = new Map<string, Grant>();

	/** Insert or replace a grant. */
	record(grant: Grant): void {
		this.grants.set(this.key(grant.tool, grant.path), grant);
	}

	/**
	 * Look up a session grant for this (toolClass, path). A "write"
	 * grant covers both `write` and `edit`; a "read" grant covers
	 * `read`/`grep`/`find`/`ls`. Returns undefined if no grant exists.
	 */
	lookup(tool: GrantClass, p: string): Grant | undefined {
		return this.grants.get(this.key(tool, p));
	}

	/**
	 * Reconstitute the in-memory map from a list of grant records loaded
	 * from session storage on resume/fork. Called once at session_start.
	 *
	 * Later entries overwrite earlier ones for the same key — the latest
	 * recorded decision wins, which matches user expectation when they
	 * granted, denied, then granted again across fork/resume.
	 */
	hydrate(records: unknown[]): void {
		this.grants.clear();
		for (const v of records) {
			if (isGrant(v)) this.record(v);
		}
	}

	/** All grants, in insertion order. For `/fence` display. */
	all(): Grant[] {
		return Array.from(this.grants.values());
	}

	private key(tool: GrantClass, p: string): string {
		return `${tool}::${p}`;
	}
}

/**
 * Validate a value coming back from `pi.appendEntry`-recorded data.
 *
 * Defensive: session storage is on disk and could theoretically be
 * corrupted or hand-edited. Reject anything that doesn't conform.
 */
export function isGrant(v: unknown): v is Grant {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return (
		(o.tool === "read" || o.tool === "write") &&
		typeof o.path === "string" &&
		(o.kind === "session" || o.kind === "persist") &&
		typeof o.ts === "string"
	);
}
