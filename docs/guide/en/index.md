[简体中文](../zh-CN/index.md)

# orca-board Guide

This guide walks through installing, configuring, diagnosing, upgrading, rolling back, and uninstalling `orca-board` on Linux (`x86_64`, `aarch64`) and macOS (`arm64`, `x86_64`).

## Install and Verify the Public Key Fingerprint

`orca-board` installs entirely into your home directory (`~/.local/share/orca-board` and `~/.local/bin/orca` by default) and never runs `sudo` inside the installer pipeline.

Run `install.sh` and enforce the Ed25519 release public key SHA-256 fingerprint published on the official GitHub Release page:

```bash
curl -fsSL https://github.com/ng-organization/orca-board/releases/latest/download/install.sh | sh -s -- --expected-key-fingerprint <64-char-sha256-hex>
```

What `install.sh` guarantees:

- Verifies `SHA256SUMS.txt` first and scans every `tar` archive entry for unsafe paths or symlinks before extracting anything to disk.
- Computes, prints, and enforces `--expected-key-fingerprint` outside the candidate bundle before running any binary inside it. When host `node` or OpenSSL 3+ is available, verifies `release-manifest.sig.json` externally before executing any bundled program, blocking substituted bundles. On a bare machine with neither host `node` nor OpenSSL 3+ (such as bare macOS with only LibreSSL), no external verifier is available and first install falls back to the candidate bundle's own `node` for self-check: in that case, first install relies only on the release source and HTTPS, and external fingerprint comparison cannot stop a substituted bundle (an attacker can keep the real public key and skip verification inside the replaced `node`); install host `node` or OpenSSL 3+ first if you need independent protection on first install. After installation completes, all reinstalls and `orca upgrade` verify strictly with the locally installed `current/bin/node` and pinned public key, never trusting programs inside the candidate bundle, and block any `releaseSeq` downgrade.
- Writes a POSIX wrapper launcher at `~/.local/bin/orca` (add `~/.local/bin` to your `PATH` if needed) and an atomic `install-receipt.json`. Pass `--no-setup` in automated scripts when you want to run setup later.

## First-Time Setup and Adopting an Existing Checkout

After installing, run interactive setup (or pass `--non-interactive` in scripts):

```bash
orca setup
```

`orca setup` checks `herdr-core` (`hc >= 0.1.23`) and local AI programs without making outbound login calls, installs the bundled `git`/`gh` leak-guard shims (bound to an independent runtime at `~/.local/share/orca-board-shims/runtime/node` alongside pinned `gitleaks`), records stable command paths in `~/.config/orca-board/config.toml`, registers the background service (`systemd --user` on Linux or `launchd` on macOS, where macOS 13+ shows a "Node.js Foundation" Background Items prompt that should remain enabled), checks optional Tailscale HTTPS access, and guides first-device pairing (`orca pair` or `orca open`).

If you previously ran the server manually from a local git checkout, migrate that service in place without losing your database, environment overrides, or paired devices:

```bash
orca setup --adopt --from-checkout /path/to/orca-board
```

`orca setup --adopt` backs up the previous service unit/plist and SQLite database, packages the clean `origin/main` checkout for your current platform, rewrites the service to `<install_root>/current/bin/node`, and verifies that the live `buildId` and database row counts match.

## Health Diagnostics

Run a read-only check across installation layout, receipt, configuration, orchestration tables, leak-guard shims, background service `buildId` consistency, SQLite schema/backups, and Tailscale status:

```bash
orca doctor
orca doctor --json
```

## Viewing Quota

The Quota page groups account 5-hour and 7-day usage by AI program. `orca-board` never stores login credentials or calls private usage APIs directly; instead, it runs local quota query tools installed on the machine:

- **Auto-detect and configure**: Running `orca setup` detects known quota query tools already installed on the machine and writes their commands to `~/.config/orca-board/config.toml` without overwriting existing entries.
- **Read-only checks**: Run `orca doctor` anytime to inspect whether each AI program's quota command is ready without modifying files or making network calls.
- **Install a public query tool**: When a supported public query tool is missing, both the Quota page and `orca doctor` show the tool name and install command. For example, Claude Code supports the public tool `claude-swap` (CLI `cswap`):

```bash
uv tool install claude-swap
orca setup
```

After installing, run `orca setup` and refresh the Quota page to view usage.

- **Programs without a public query tool**: For AI programs that have no public query tool available yet (such as Codex, or tools without a public install command), the Quota page and `orca doctor` state that clearly rather than reporting a configuration error.
- **Manual `quota_command` configuration**: To wire up a custom script or explicit query command, configure `quota_command` manually in `~/.config/orca-board/config.toml` following ADR 0027 (placeholder values below):

```toml
[providers.claude_code]
quota_command = ["cswap", "list", "--json"]
```

## Role Secret-Read Denials and Known Limits

When `orca-board` launches roles with Claude Code or `agy`, it automatically applies read-deny rules from a shared list of common credential and secret locations (covering SSH, cloud and cluster configs, package registries, browser profiles and keychains, AI program and `orca-board` credentials, and every filename starting with `.env` except `.env.example`, `.env.sample`, and `.env.template`). For `agy` roles, it also narrows verifier file writes to the working directory and explicitly disables non-workspace access (`allowNonWorkspaceAccess: false`).

Keep the following trade-off and known limits in mind:

- **Trade-off of the `.env` prefix rule**: Every filename starting with `.env` other than `.env.example`, `.env.sample`, and `.env.template` is blocked, so Claude Code and `agy` roles also cannot read `.environment` or a version-controlled `.envrc` committed to the repository (an explicit exception to tracked repository files remaining readable).
- **Commands allowed for `agy` workers can still read secrets**: Terminal sandboxing is not enabled for `agy` yet, so commands automatically allowed for `agy` workers (such as `git` and `pnpm`) can still read or surface secret file contents until terminal sandboxing lands (#1496).
- **Secrets created after role launch may remain readable**: Because `agy` file rules do not support wildcards, filename-based secret denies are generated as absolute paths from files that already exist before launch; matching secret files created after an `agy` role starts may remain readable for that session.
- **Codex roles are not covered yet**: Roles launched with Codex do not enforce this secret-read deny list yet (#1556).

## Upgrading and Rolling Back

Upgrade from official signed GitHub Releases, or package directly from a clean local `origin/main` checkout on developer machines:

```bash
# Check or upgrade from official signed releases
orca upgrade --check
orca upgrade

# Upgrade from a clean local checkout on origin/main
orca upgrade --from-checkout /path/to/orca-board
```

Before stopping the running service, `orca upgrade` stages the candidate version, tests `orca --version`, validates your configuration and orchestration tables, dry-runs SQLite migrations on a `VACUUM INTO` copy, and previews default model table changes. After switching `current`, it verifies `/health` (`pid`, `buildId`, `releaseVersion`) and the served board entry assets, automatically rolling back on failure.

To manually return to the previous version (or the pre-adopt service backup) and restore its pre-upgrade database backup (saving the current database to `backups/pre-rollback-<timestamp>.sqlite`):

```bash
orca upgrade --rollback
```

## Uninstalling and Separate Leak-Guard Removal

Remove the managed background service, port-matched `tailscale serve` rules, `~/.local/bin/orca`, and `<install_root>`:

```bash
# Keep configuration, paired devices, SQLite database, backups, and logs
orca uninstall

# Also remove configuration, credentials, SQLite database, backups, and logs
orca uninstall --purge
```

Both `orca uninstall` and `orca uninstall --purge` deliberately skip and preserve all outbound leak-guard components: `~/.local/bin/git`, `~/.local/bin/gh`, `~/.local/share/orca-board-shims/` (including `runtime/node` and `bin/gitleaks`), `~/.config/orca-board/gitleaks-private.toml`, and `~/.config/orca-board/owner-quote-exclude.txt`. Because the shims run on their own independent `runtime/node`, `git push` and `gh` leak-guard checks keep working cleanly after `orca-board` is uninstalled. Relaxing or removing leak-guard protection is always an independent decision: if you ever choose to remove those shims, delete `~/.local/bin/git`, `~/.local/bin/gh`, and `~/.local/share/orca-board-shims/` separately by hand.
