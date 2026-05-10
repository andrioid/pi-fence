/**
 * pi-fence — single source of FS/exec policy across two enforcement layers:
 *
 *   1. Bash subprocesses, wrapped via the `fence` binary
 *      (kernel-level sandbox: Seatbelt on macOS, bubblewrap+Landlock on Linux).
 *      Affects the LLM `bash` tool and user `!` / `!!` commands.
 *
 *   2. Pi's own file tools (read, write, edit, grep, find, ls), gated by an
 *      in-process `tool_call` interceptor that consumes the *same* resolved
 *      `fence config show` policy. The two layers cannot disagree because
 *      they read the same source.
 *
 * Configure via `fence.jsonc` (project-local) or `~/.config/fence/fence.jsonc`.
 * This extension itself has no config beyond the `--no-fence` flag.
 *
 * Surface (passes 0+1+2):
 *   - bash + user_bash wrapping
 *   - tool_call interceptor for the six file tools, with structured block
 *     messages back to the LLM (policy/decide.ts)
 *   - footer status state machine (PLAN §12)
 *   - /fence, /fence reload, /fence init, /fence log slash commands
 *   - one-shot footgun lint warnings at session_start
 *   - interactive grant prompt with [once / session / persist / deny],
 *     default-deny, realpath display, 500ms anti-fatfinger, persist
 *     second-confirm
 *   - session-scoped grants persisted via pi.appendEntry, restored on
 *     fork/resume
 *   - persist-to-disk grants edit-or-scaffold the project-root fence.jsonc,
 *     ajv-validated, atomic-written, with .bak.<ts> backups
 *   - audit log at ~/.pi/agent/pi-fence.log with daily rotation, 7-day
 *     retention, every block + every grant
 *   - per-turn rate limit: 3+ denials trigger a batch prompt
 *
 * Requires the `fence` binary on PATH: https://github.com/Use-Tusk/fence
 * Use `--no-fence` to bypass enforcement on both layers for the session.
 */

import { execFileSync } from "node:child_process";
import type { CustomEntry, ExtensionAPI, ExtensionContext, SessionEntry, ToolCallEvent } from "@mariozechner/pi-coding-agent";
import { createBashTool, createLocalBashOperations } from "@mariozechner/pi-coding-agent";
import { resolveConfig, type ResolvedPolicy } from "./policy/resolve.js";
import { canonicalize } from "./policy/match.js";
import { decide, formatBlockReason, isFsTool, isWriteTool, type FsTool } from "./policy/decide.js";
import { lintPolicy } from "./policy/lint.js";
import { decideScaffold, scaffoldStarterConfig } from "./policy/scaffold.js";
import { append as auditAppend, tail as auditTail, type AuditDecision } from "./audit.js";
import { GrantStore, grantClass, type Grant } from "./grants/store.js";
import { promptForBatch, promptForGrant } from "./grants/prompt.js";
import { persistGrant } from "./grants/persist.js";

const GRANT_CUSTOM_TYPE = "pi-fence-grant";
const RATE_LIMIT_THRESHOLD = 3;

/** POSIX single-quote escape: wraps `s` in `'…'`, escaping any embedded `'`. */
function shQuote(s: string): string {
	return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Rewrite a bash command so it runs inside `fence`.
 *
 * The bash tool spawns `bash -c <command>`. By prefixing with `exec`, the
 * outer bash replaces itself with fence — no orphan bash process.
 */
function fenceWrap(command: string): string {
	return `exec fence -c ${shQuote(command)}`;
}

/** Probe whether `fence` is on PATH and runnable. */
function detectFence(): { ok: true; version: string } | { ok: false; error: string } {
	try {
		const out = execFileSync("fence", ["--version"], {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 2000,
		});
		return { ok: true, version: out.split("\n")[0]?.trim() ?? "unknown" };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

/**
 * Extract the path argument from a tool_call event for an FS tool.
 *
 * `read`/`write`/`edit` always carry `path`. `grep`/`find`/`ls` have an
 * optional `path` that defaults to cwd. Returns the *raw* path the
 * caller supplied (un-canonicalized); the tool_call handler canonicalizes.
 */
function extractToolPath(event: ToolCallEvent, cwd: string): string | undefined {
	const input = event.input as Record<string, unknown>;
	switch (event.toolName) {
		case "read":
		case "write":
		case "edit":
			return typeof input.path === "string" ? input.path : undefined;
		case "grep":
		case "find":
		case "ls":
			return typeof input.path === "string" ? input.path : cwd;
		default:
			return undefined;
	}
}

/** Compose the footer status string per PLAN §12. See pass-1 commentary. */
function statusLine(state: {
	bashActive: boolean;
	fsActive: boolean;
	hasFsRules: boolean;
	disabledBy: "no-flag" | "missing" | undefined;
}): { text: string; color: "accent" | "warning" | "error" } {
	if (state.disabledBy === "no-flag") return { text: "\u26a0 unfenced (--no-fence)", color: "warning" };
	if (state.disabledBy === "missing") return { text: "\u26a0 unfenced (fence missing)", color: "error" };
	if (state.bashActive && state.fsActive && state.hasFsRules) return { text: "\ud83d\udd12 fenced (bash + fs)", color: "accent" };
	if (state.bashActive && !state.hasFsRules) return { text: "\ud83d\udd12 fenced (bash) \u2014 no policy", color: "accent" };
	if (state.bashActive) return { text: "\ud83d\udd12 fenced (bash)", color: "accent" };
	return { text: "\u26a0 unfenced", color: "warning" };
}

/** Pretty-print a resolved policy for the `/fence` command. */
function renderPolicy(policy: ResolvedPolicy, grants: Grant[]): string {
	const lines: string[] = [];
	lines.push("pi-fence — resolved policy");
	lines.push("");
	if (!policy.available) {
		lines.push("  fence binary not available; both layers are no-ops.");
		return lines.join("\n");
	}
	lines.push(`  cwd:   ${policy.cwd}`);
	lines.push(`  home:  ${policy.home}`);
	lines.push(`  case-insensitive fs: ${policy.caseInsensitive ? "yes" : "no"}`);
	if (policy.chain.length > 0) {
		lines.push("  chain:");
		for (const f of policy.chain) lines.push(`    - ${f}`);
	} else {
		lines.push("  chain: <built-in defaults only>");
	}
	const fs = policy.resolved.filesystem ?? {};
	lines.push("");
	lines.push(`  filesystem (applies to: bash + fs):`);
	lines.push(`    defaultDenyRead: ${fs.defaultDenyRead ?? false}`);
	for (const field of ["allowRead", "denyRead", "allowWrite", "denyWrite"] as const) {
		const list = fs[field] ?? [];
		if (list.length === 0) {
			lines.push(`    ${field}: []`);
			continue;
		}
		lines.push(`    ${field}:`);
		for (const p of list) {
			const tag = field === "denyWrite" && policy.mandatoryDenyWrite.includes(p) ? "  [pi-fence mandatory]" : "";
			lines.push(`      - ${p}${tag}`);
		}
	}
	const network = (policy.resolved as { network?: { allowedDomains?: string[]; deniedDomains?: string[] } }).network;
	if (network) {
		lines.push("");
		lines.push("  network (applies to: bash):");
		lines.push(`    allowedDomains: ${network.allowedDomains?.length ?? 0} entries`);
		lines.push(`    deniedDomains:  ${network.deniedDomains?.length ?? 0} entries`);
	}
	if (grants.length > 0) {
		lines.push("");
		lines.push(`  session grants (cleared on /new):`);
		for (const g of grants) lines.push(`    - [${g.tool}/${g.kind}] ${g.path}`);
	}
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.registerFlag("no-fence", {
		description: "Disable pi-fence wrapping for this session",
		type: "boolean",
		default: false,
	});

	const cwd = process.cwd();
	const localBash = createBashTool(cwd);
	const fencedBash = createBashTool(cwd, {
		spawnHook: ({ command, cwd, env }) => ({
			command: fenceWrap(command),
			cwd,
			env,
		}),
	});

	let fenceAvailable = false;
	/** Cached resolved policy. Refreshed on session_start and `/fence reload`. */
	let policy: ResolvedPolicy | undefined;
	/** Lint warning IDs already shown — prevents repeat fires across reloads. */
	const lintShown = new Set<string>();
	/** Session-grant store. Hydrated from session entries on session_start. */
	const grants = new GrantStore();

	// Per-turn rate-limit state. Reset at turn_end.
	let deniedThisTurn = new Set<string>();
	let turnMode: "individual" | "allow-all-once" | "deny-all" = "individual";
	/** True while we're awaiting the batch prompt — prevents racing concurrent denials from re-prompting. */
	let batchPromptInFlight = false;

	const bashActive = () => fenceAvailable && !pi.getFlag("no-fence");
	const fsActive = () => fenceAvailable && !pi.getFlag("no-fence") && !!policy?.available;

	const refreshStatus = (ctx: ExtensionContext) => {
		const disabledBy = !fenceAvailable ? "missing" : pi.getFlag("no-fence") ? "no-flag" : undefined;
		const { text, color } = statusLine({
			bashActive: bashActive(),
			fsActive: fsActive(),
			hasFsRules: !!policy?.hasFsRules,
			disabledBy,
		});
		ctx.ui.setStatus("pi-fence", ctx.ui.theme.fg(color, text));
	};

	const refreshPolicy = async (): Promise<ResolvedPolicy> => {
		policy = await resolveConfig({ cwd });
		return policy;
	};

	/**
	 * Reconstruct in-memory session grants from session storage.
	 *
	 * On session_start we walk the entry list for `custom` entries with
	 * our customType. Defensive validation via `isGrant` guards against
	 * corrupted/hand-edited entries; bad ones are silently dropped.
	 */
	const hydrateGrants = (entries: SessionEntry[]) => {
		const found: unknown[] = [];
		for (const e of entries) {
			if (e.type !== "custom") continue;
			const ce = e as CustomEntry;
			if (ce.customType !== GRANT_CUSTOM_TYPE) continue;
			found.push(ce.data);
		}
		// `hydrate` validates each entry via isGrant; bad records are dropped.
		grants.hydrate(found);
	};

	/**
	 * Per-session memo so a user who declines the scaffold isn't re-prompted
	 * on every `/fence reload` or pi-internal session_start re-fire.
	 * Cleared on process restart — declining is a per-session decision.
	 */
	let scaffoldDeclinedThisSession = false;

	/**
	 * On a fresh session in a project with no fence config, offer to scaffold
	 * pi-fence's starter `fence.jsonc`. Idempotent: subsequent calls within
	 * the same session are no-ops once the user has decided.
	 *
	 * The starter template is opinionated (see `policy/starter-template.ts`):
	 * it patches the gaps in fence's built-in `code` template that break
	 * mise + language-toolchain installs under pi-fence. Users who decline
	 * fall back to `code`'s default behavior (bash works; toolchain installs
	 * may not). Users who accept get an editable JSONC committed to their
	 * repo.
	 */
	const maybeOfferScaffold = async (ctx: ExtensionContext): Promise<void> => {
		if (scaffoldDeclinedThisSession) return;
		if (!ctx.hasUI) return; // headless: never prompt; user wires fence.jsonc upfront
		if (!policy) return;

		const decision = decideScaffold({ cwd, chain: policy.chain });
		if (!decision.needed) {
			// Project already has a config. Stay quiet.
			return;
		}
		if (!decision.targetFile) return; // type guard; reason `ready-to-scaffold` always sets it

		const confirmed = await ctx.ui.confirm(
			"pi-fence: scaffold fence.jsonc?",
			`This project has no fence policy.\n\n` +
				`Pi-fence ships a starter tuned for agent workflows: mise / npm / language-toolchain\n` +
				`installs work, project secrets (.env, *.pem, *.key) stay protected, common destructive\n` +
				`commands (git push, npm publish, sudo, ...) are denied. You can edit the file freely\n` +
				`afterwards; pi-fence won't overwrite it.\n\n` +
				`Create ${decision.targetFile}?`,
		);

		if (!confirmed) {
			scaffoldDeclinedThisSession = true;
			ctx.ui.notify(
				"pi-fence: skipped scaffolding. Run `/fence scaffold` later, or `/fence init` for a minimal stub. " +
					"Without a project policy, mise + toolchain installs may fail (see pi-fence README).",
				"info",
			);
			return;
		}

		const result = scaffoldStarterConfig(decision.targetFile);
		if (!result.ok) {
			ctx.ui.notify(`pi-fence: scaffold failed \u2014 ${result.error ?? "unknown error"}.`, "error");
			scaffoldDeclinedThisSession = true; // don't loop on a persistent fs error
			return;
		}

		// Re-resolve so the policy now reflects the just-written file.
		await refreshPolicy();
		refreshStatus(ctx);
		ctx.ui.notify(
			`pi-fence: created ${result.targetFile}. Consider committing it so teammates share the same policy. ` +
				`Run \`/fence\` to inspect, or edit the file directly and \`/fence reload\`.`,
			"info",
		);
	};

	pi.on("session_start", async (_event, ctx) => {
		const probe = detectFence();
		fenceAvailable = probe.ok;

		if (!probe.ok) {
			ctx.ui.notify(
				"pi-fence: `fence` not found on PATH \u2014 falling back to unsandboxed bash. " +
					"Install from https://github.com/Use-Tusk/fence to enable wrapping.",
				"warning",
			);
			refreshStatus(ctx);
			return;
		}

		if (pi.getFlag("no-fence")) {
			ctx.ui.notify(`pi-fence: ${probe.version} detected, but disabled via --no-fence`, "info");
			refreshStatus(ctx);
			return;
		}

		await refreshPolicy();
		refreshStatus(ctx);

		// Hydrate session grants from prior entries (covers fork + resume).
		try {
			hydrateGrants(ctx.sessionManager.getEntries());
		} catch {
			// session manager not ready yet on some startup paths; harmless
		}

		if (policy?.available) {
			await maybeOfferScaffold(ctx);
		}

		if (policy) {
			for (const w of lintPolicy(policy)) {
				if (lintShown.has(w.id)) continue;
				lintShown.add(w.id);
				ctx.ui.notify(w.message, "warning");
			}
		}
	});

	// Reset per-turn rate-limit state. The same agent loop run that
	// triggered N denials shouldn't carry that state into the next user
	// turn — fresh prompt budget each turn.
	pi.on("turn_end", () => {
		deniedThisTurn = new Set();
		turnMode = "individual";
		batchPromptInFlight = false;
	});

	// LLM-issued `bash` tool — overrides the built-in.
	pi.registerTool({
		...fencedBash,
		label: "bash (fenced)",
		async execute(id, params, signal, onUpdate, _ctx) {
			const tool = bashActive() ? fencedBash : localBash;
			return tool.execute(id, params, signal, onUpdate);
		},
	});

	// User `!` / `!!` commands.
	pi.on("user_bash", () => {
		if (!bashActive()) return;
		const ops = createLocalBashOperations();
		return {
			operations: {
				exec: (command, cwd, options) => ops.exec(fenceWrap(command), cwd, options),
			},
		};
	});

	/**
	 * Record a grant: in-memory store + session entry + audit log.
	 *
	 * Persist grants ALSO go through `persistGrant()` to write fence.jsonc.
	 * That happens before this is called so a failed disk write doesn't
	 * leave a session entry pointing at nothing.
	 */
	const recordGrant = (g: Grant, decision: AuditDecision, rule: string) => {
		grants.record(g);
		try {
			pi.appendEntry(GRANT_CUSTOM_TYPE, g);
		} catch {
			// session not writable (e.g. read-only mode); in-memory grant still applies for this session
		}
		auditAppend({
			ts: new Date().toISOString(),
			session: safeSessionId(),
			decision,
			tool: g.tool,
			path: g.path,
			rule,
			pattern: null,
		});
	};

	const safeSessionId = (): string | undefined => {
		// Best-effort: many ctx paths expose sessionManager but we don't
		// have the ctx here. Audit gracefully omits the session id when
		// undefined.
		return undefined;
	};

	// FS-policy layer: gate the six file tools.
	pi.on("tool_call", async (event, ctx) => {
		if (!fsActive() || !policy) return; // fail-open per PLAN §3
		if (!isFsTool(event.toolName)) return;

		const rawPath = extractToolPath(event, policy.cwd);
		if (rawPath === undefined) return;

		const tool = event.toolName as FsTool;
		const absPath = canonicalize(rawPath, policy.cwd);
		const klass = grantClass(tool);

		// Lookup order (PLAN §8): session grants first, then decide().
		if (grants.lookup(klass, absPath)) return;

		const decision = decide(tool, absPath, policy);
		if (decision.allow) return;

		// At this point the policy says block. Audit it unconditionally —
		// even if a grant is about to flip it to allow, the structured
		// record matters for forensics ("what did the policy think before
		// the user intervened?").
		auditAppend({
			ts: new Date().toISOString(),
			session: ctx.sessionManager.getSessionId(),
			decision: "block",
			tool,
			path: absPath,
			rule: decision.rule,
			pattern: decision.pattern ?? null,
		});

		// Mandatory denies are non-overridable — never prompt.
		if (decision.mandatory) {
			return { block: true, reason: formatBlockReason(tool, absPath, decision) };
		}

		// Headless: deny is final, return structured error to LLM.
		if (!ctx.hasUI) {
			return { block: true, reason: formatBlockReason(tool, absPath, decision) };
		}

		// Per-turn rate limiter (PLAN §8). Track distinct denied paths;
		// on the Nth distinct one, ask the user how to handle the rest.
		deniedThisTurn.add(absPath);

		if (turnMode === "deny-all") {
			return { block: true, reason: formatBlockReason(tool, absPath, decision) };
		}
		if (turnMode === "allow-all-once") {
			// User opted in to allow the rest of the turn. Each is a
			// "grant-once" for audit purposes; we don't record session grants.
			auditAppend({
				ts: new Date().toISOString(),
				session: ctx.sessionManager.getSessionId(),
				decision: "grant-once",
				tool: klass,
				path: absPath,
				rule: decision.rule,
				pattern: decision.pattern ?? null,
			});
			return; // allow
		}

		// `individual` mode: prompt unless the threshold tripped this very
		// call, in which case open the batch confirm first.
		if (deniedThisTurn.size >= RATE_LIMIT_THRESHOLD && !batchPromptInFlight) {
			batchPromptInFlight = true;
			let mode: "individual" | "allow-all-once" | "deny-all";
			try {
				mode = await promptForBatch(ctx, deniedThisTurn.size);
			} finally {
				batchPromptInFlight = false;
			}
			turnMode = mode;
			if (mode === "deny-all") {
				return { block: true, reason: formatBlockReason(tool, absPath, decision) };
			}
			if (mode === "allow-all-once") {
				auditAppend({
					ts: new Date().toISOString(),
					session: ctx.sessionManager.getSessionId(),
					decision: "grant-once",
					tool: klass,
					path: absPath,
					rule: decision.rule,
					pattern: decision.pattern ?? null,
				});
				return;
			}
			// fall through to individual prompt for this call
		}

		const choice = await promptForGrant(ctx, {
			tool,
			requestedPath: rawPath,
			realPath: absPath,
			rule: decision.rule,
		});

		switch (choice) {
			case "deny":
				return { block: true, reason: formatBlockReason(tool, absPath, decision) };
			case "once": {
				auditAppend({
					ts: new Date().toISOString(),
					session: ctx.sessionManager.getSessionId(),
					decision: "grant-once",
					tool: klass,
					path: absPath,
					rule: decision.rule,
					pattern: decision.pattern ?? null,
				});
				return;
			}
			case "session": {
				const grant: Grant = { tool: klass, path: absPath, kind: "session", ts: new Date().toISOString() };
				recordGrant(grant, "grant-session", decision.rule);
				return;
			}
			case "persist": {
				const result = await persistGrant({
					cwd: ctx.cwd,
					tool: klass,
					path: absPath,
					chain: policy.chain,
				});
				if (!result.ok) {
					ctx.ui.notify(`pi-fence: persist failed — ${result.error}. Granting for session only.`, "error");
					const grant: Grant = { tool: klass, path: absPath, kind: "session", ts: new Date().toISOString() };
					recordGrant(grant, "grant-session", decision.rule);
					return;
				}
				const grant: Grant = { tool: klass, path: absPath, kind: "persist", ts: new Date().toISOString() };
				recordGrant(grant, "grant-persist", decision.rule);
				ctx.ui.notify(
					result.created
						? `pi-fence: created ${result.targetFile} with this grant.`
						: `pi-fence: added grant to ${result.targetFile}.`,
					"info",
				);
				// Refresh policy so the persisted rule takes effect immediately
				// for the *bash* layer too (and so /fence reflects reality).
				await refreshPolicy();
				refreshStatus(ctx);
				return;
			}
		}
	});

	// /fence — show resolved policy, log tail, reload, init.
	pi.registerCommand("fence", {
		description: "Show pi-fence policy. Subcommands: reload, init, log [N].",
		async handler(args, ctx) {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0] ?? "";
			if (sub === "" || sub === "show") {
				if (!policy) await refreshPolicy();
				if (!policy) {
					ctx.ui.notify("pi-fence: no policy loaded.", "warning");
					return;
				}
				ctx.ui.notify(renderPolicy(policy, grants.all()), "info");
				return;
			}
			if (sub === "reload") {
				await refreshPolicy();
				refreshStatus(ctx);
				ctx.ui.notify("pi-fence: policy reloaded.", "info");
				return;
			}
			if (sub === "init") {
				try {
					const out = execFileSync("fence", ["config", "init"], {
						cwd: ctx.cwd,
						encoding: "utf-8",
						stdio: ["ignore", "pipe", "pipe"],
						timeout: 5000,
					});
					await refreshPolicy();
					refreshStatus(ctx);
					ctx.ui.notify(`pi-fence: ${out.trim() || "fence config init complete."}`, "info");
				} catch (e) {
					ctx.ui.notify(`pi-fence: \`fence config init\` failed — ${e instanceof Error ? e.message : String(e)}`, "error");
				}
				return;
			}
			if (sub === "scaffold") {
				// Force pi-fence's starter template, even if the user previously
				// declined the session_start prompt. Refuses to clobber an
				// existing project config.
				if (!policy) await refreshPolicy();
				if (!policy) {
					ctx.ui.notify("pi-fence: cannot scaffold; fence binary not available.", "error");
					return;
				}
				const decision = decideScaffold({ cwd: ctx.cwd, chain: policy.chain });
				if (!decision.needed) {
					ctx.ui.notify(
						`pi-fence: project already has a fence config (${decision.matchedConfig ?? "unknown"}). ` +
							"Edit it directly, or remove it and re-run `/fence scaffold`.",
						"info",
					);
					return;
				}
				if (!decision.targetFile) return;
				const result = scaffoldStarterConfig(decision.targetFile);
				if (!result.ok) {
					ctx.ui.notify(`pi-fence: scaffold failed — ${result.error ?? "unknown error"}.`, "error");
					return;
				}
				await refreshPolicy();
				refreshStatus(ctx);
				scaffoldDeclinedThisSession = false;
				ctx.ui.notify(
					`pi-fence: created ${result.targetFile}. Consider committing it.`,
					"info",
				);
				return;
			}
			if (sub === "log") {
				const n = parts[1] ? Math.max(1, Math.min(500, parseInt(parts[1], 10) || 20)) : 20;
				const entries = auditTail(n);
				if (entries.length === 0) {
					ctx.ui.notify("pi-fence: audit log is empty.", "info");
					return;
				}
				const lines: string[] = [`pi-fence audit log (last ${entries.length}):`, ""];
				for (const e of entries) {
					const tag = e.decision.padEnd(14);
					const pat = e.pattern ? ` [${e.pattern}]` : "";
					lines.push(`  ${e.ts}  ${tag}  ${e.tool.padEnd(5)}  ${e.path}  (${e.rule}${pat})`);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			ctx.ui.notify(
				`pi-fence: unknown subcommand "${sub}". Try /fence, /fence reload, /fence init, /fence scaffold, /fence log.`,
				"warning",
			);
		},
	});

	// Reference suppress for diagnostics.
	void isWriteTool;
}
