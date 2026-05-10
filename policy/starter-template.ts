/**
 * Pi-fence starter `fence.jsonc` template.
 *
 * This is a vendored, opinionated baseline that pi-fence scaffolds into
 * project roots that have no existing fence config. It is intentionally
 * self-contained (no `extends`) because fence's slice-merge semantics
 * are append-only — a child config cannot remove inherited rules. The
 * only way to express "I want code's allowlist but a *narrower*
 * denyWrite" is to author the policy from scratch.
 *
 * What this template is, relative to fence's built-in `code`:
 *
 *   - Same network allowlist + deniedDomains, plus the language-toolchain
 *     CDNs that fence's `code` doesn't carry today (mise infra, nodejs.org,
 *     dl.google.com, hashicorp, rust). These cover the most common
 *     `mise install <runtime>@<ver>` workflows.
 *
 *   - Same `allowWrite` set, plus `~/Library/Caches/**`. mise on macOS
 *     resolves its cache to `~/Library/Caches/mise/` (platform dirs
 *     convention); without this every install fails with EPERM mid-tar.
 *
 *   - Same `denyRead` (secret/credentials carve-out). Unchanged.
 *
 *   - **denyWrite scoped to the project tree (`./**\/...`)** instead of
 *     `**\/...`. Same security signal — agent can't write `.env`,
 *     `*.pem`, `*.key` into the repo — but no longer false-positives on
 *     tarball test fixtures (Go stdlib, Node source, npm packages with
 *     test certs) extracted into ~/.local/share, /tmp, or any cache dir.
 *
 *   - Same `command.deny` list (git push, npm publish, sudo, gh ...).
 *     Unchanged.
 *
 * When fence's `code` template gains new rules upstream, this file needs
 * a manual resync. Diff against `fence config show --template code | jq -S .`
 * and update accordingly. Bumped versions of pi-fence may ship with a
 * refreshed template; users who want to follow upstream more closely can
 * delete their project `fence.jsonc` and let pi-fence re-scaffold (or
 * change the file to `extends: "code"` and accept the mise/npm gaps).
 *
 * Pi-fence source-of-truth diff is recorded in PLAN.md §"Starter template".
 */

/**
 * The literal JSONC content pi-fence writes when scaffolding. We keep
 * comments in the on-disk file so users can read what each section does
 * without leaving their editor — that's why this is a string and not a
 * structured object piped through JSON.stringify.
 *
 * Trailing newline is intentional (POSIX text-file convention).
 */
export const STARTER_TEMPLATE = `// fence.jsonc — pi-fence starter policy.
//
// Scaffolded by pi-fence. Edit freely; pi-fence will not overwrite it.
// Reference: https://github.com/Use-Tusk/fence/blob/main/docs/configuration.md
//
// Why this is self-contained instead of \`extends: "code"\`: fence's
// \`code\` template carries a global \`denyWrite: ["**/*.pem", "**/*.key", ...]\`
// that false-positives on language-toolchain extractions (e.g. Go's
// crypto/tls/testdata/*.pem). Slice fields only append on extends, so
// the only way to scope those denies to the project tree is to author
// the full policy here. See pi-fence README §"Project scaffolding"
// for the rationale and how this template differs from \`code\`.
{
  "$schema": "https://raw.githubusercontent.com/Use-Tusk/fence/main/docs/schema/fence.schema.json",
  "allowPty": true,

  "network": {
    "allowedDomains": [
      // LLM providers
      "api.openai.com",
      "*.anthropic.com",
      "api.githubcopilot.com",
      "generativelanguage.googleapis.com",
      "api.mistral.ai",
      "api.cohere.ai",
      "api.together.xyz",
      "openrouter.ai",
      "api.morphllm.com",
      "*.amazonaws.com",
      "opencode.ai",
      "api.opencode.ai",
      "ampcode.com",
      "*.ampcode.com",
      "*.factory.ai",
      "api.workos.com",
      "*.cursor.sh",
      "data.charm.land",
      "catwalk.charm.sh",
      "*.githubcopilot.com",
      "models.dev",

      // Source hosting
      "github.com",
      "api.github.com",
      "raw.githubusercontent.com",
      "codeload.github.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com",
      "gitlab.com",

      // Package registries
      "registry.npmjs.org",
      "*.npmjs.org",
      "registry.yarnpkg.com",
      "pypi.org",
      "files.pythonhosted.org",
      "crates.io",
      "static.crates.io",
      "index.crates.io",
      "proxy.golang.org",
      "sum.golang.org",
      "formulae.brew.sh",

      // Language toolchain CDNs (pi-fence additions over fence's "code")
      "*.jdx.dev",                  // mise infrastructure (mise.jdx.dev, mise-versions.jdx.dev)
      "nodejs.org",                 // node downloads (mise install node@...)
      "dl.google.com",              // go downloads (mise install go@...)
      "static.rust-lang.org",       // rust toolchains (mise install rust@...)
      "releases.hashicorp.com"      // terraform/vault/consul/...
    ],
    "deniedDomains": [
      "169.254.169.254",
      "metadata.google.internal",
      "instance-data.ec2.internal",
      "statsig.anthropic.com",
      "*.sentry.io"
    ],
    "allowLocalBinding": true,
    "allowLocalOutbound": true
  },

  "filesystem": {
    // Reads are default-allow; only the listed paths are blocked.
    // Common credential/secret stores — kept identical to fence "code".
    "denyRead": [
      "~/.ssh/id_*",
      "~/.ssh/config",
      "~/.ssh/*.pem",
      "~/.gnupg/**",
      "~/.aws/**",
      "~/.config/gcloud/**",
      "~/.kube/**",
      "~/.docker/**",
      "~/.pypirc",
      "~/.netrc",
      "~/.git-credentials",
      "~/.cargo/credentials",
      "~/.cargo/credentials.toml"
    ],

    // Writes are default-deny; only listed paths are writable.
    "allowWrite": [
      // Project + scratch
      ".",
      "/tmp",

      // Generic caches
      "~/.cache",
      "~/.cache/**",
      "~/Library/Caches/**",        // macOS platform cache (mise, many tools) — pi-fence addition

      // Pi & sibling agent state dirs (so agents can persist their own state)
      "~/.pi/**",
      "~/.claude*",
      "~/.claude/**",
      "~/.amp",
      "~/.codex/**",
      "~/.cursor/**",
      "~/.opencode/**",
      "~/.gemini/**",
      "~/.factory/**",
      "~/.copilot/**",
      "~/.kiro/**",
      "~/Library/Application Support/kiro-cli/**",

      // XDG-ish state and share
      "~/.local/state/**",
      "~/.local/share/**",
      "~/.config/**",

      // Per-language tool dirs
      "~/.npm/_cacache",
      "~/.npm/_npx",
      "~/.bun/**",
      "~/.cargo/registry/**",
      "~/.cargo/git/**",
      "~/.cargo/.package-cache",

      // Misc
      "~/.zcompdump*"
    ],

    // Tripwires for "agent writing fresh secrets into the repo".
    // Scoped to ./**/* so package-manager extractions outside the project
    // (which legitimately ship test fixtures named *.pem / *.key) are not
    // false-positived. Pi-fence's mandatory denies (extension/skill dirs,
    // global fence config, audit log) are appended at runtime.
    "denyWrite": [
      "./**/.env",
      "./**/.env.*",
      "./**/*.key",
      "./**/*.pem",
      "./**/*.p12",
      "./**/*.pfx"
    ]
  },

  "command": {
    "deny": [
      // Destructive git
      "git push",
      "git reset",
      "git clean",
      "git checkout --",
      "git rebase",
      "git merge",

      // Package publishing
      "npm publish",
      "pnpm publish",
      "yarn publish",
      "cargo publish",
      "twine upload",
      "gem push",

      // Privilege
      "sudo",

      // gh — destructive / publishing / auth
      "gh pr create",
      "gh pr merge",
      "gh pr close",
      "gh pr reopen",
      "gh pr review",
      "gh pr comment",
      "gh release create",
      "gh release delete",
      "gh repo create",
      "gh repo fork",
      "gh repo delete",
      "gh issue create",
      "gh issue close",
      "gh issue comment",
      "gh gist create",
      "gh workflow run",
      "gh api",
      "gh auth login",
      "gh secret set",
      "gh secret delete",
      "gh variable set",
      "gh variable delete"
    ],
    "useDefaults": true
  }
}
`;

/**
 * Stable identifier for the template version we last shipped. Bumped
 * when STARTER_TEMPLATE changes meaningfully (new domain, new path).
 *
 * Currently unused at runtime; reserved for future "your scaffold is
 * stale" lint warnings if pi-fence wants to nudge users to refresh
 * after upstream `code` template additions.
 */
export const STARTER_TEMPLATE_VERSION = "2026.05.10";
