[简体中文](README.zh-CN.md)

# orca-board

A tool for directing multiple AI coding assistants on your own machine, built on top of `herdr-core` (`hc`) with TypeScript across server, CLI, and board.

> Status: v1 is currently under active development.

## Quick Install

Install the latest signed release bundle (including the pinned Node 26 runtime, default orchestration tables, and bundled leak-guard shims) into your home directory on Linux (`x86_64`, `aarch64`) or macOS (`arm64`, `x86_64`) without `sudo` using `install.sh`:

```bash
curl -fsSL https://github.com/ng-organization/orca-board/releases/latest/download/install.sh | sh
```

During a fresh install, `install.sh` computes and prints the SHA-256 fingerprint of the Ed25519 release public key outside the candidate bundle (enforcing `--expected-key-fingerprint` before executing anything from it). When host `node` or OpenSSL 3+ is available, it also verifies `release-manifest.sig.json` externally before running any bundled program, blocking substituted bundles. On a bare machine with neither host `node` nor OpenSSL 3+ (such as bare macOS with only LibreSSL), no external verifier is available and first install falls back to the candidate bundle's own `node` for self-check: in that case, first install relies only on the release source and HTTPS, and external fingerprint comparison cannot stop a substituted bundle (an attacker can keep the real public key and skip verification inside the replaced `node`). Install host `node` or OpenSSL 3+ first if you need independent protection on first install. After installation completes, all reinstalls and `orca upgrade` verify strictly with the locally installed `node` and pinned key and never trust programs inside the candidate bundle:

```bash
curl -fsSL https://github.com/ng-organization/orca-board/releases/latest/download/install.sh | sh -s -- --expected-key-fingerprint <64-char-sha256-hex>
```

After installation, run `orca setup` to configure dependencies, leak-guard shims, and the background service. See the [English Guide](docs/guide/en/index.md) for the full setup, diagnostics, upgrade, rollback, and uninstall walkthrough.

## Documentation

- User guides: [English Guide](docs/guide/en/index.md) · [中文使用指南](docs/guide/zh-CN/index.md)
- Release guide: [Release Guide](docs/guide/en/release.md) · [发版指南](docs/guide/zh-CN/release.md)
- Architecture decisions: [docs/adr/](docs/adr/)
- Terminology: [GLOSSARY.md](GLOSSARY.md)

## Development

```bash
pnpm install
bash tools/install-actionlint.sh
pnpm run check
```

Local checks also require `gitleaks` on `PATH` (on Linux or Apple Silicon macOS, run `bash tools/install-gitleaks.sh` to install the same pinned version as CI; on Intel macOS, install `gitleaks` via Homebrew or the official release). If your machine has no system Chrome/Chromium (or to use the same pinned headless browser as CI), install the SHA-256-verified Playwright headless shell first with `bash tools/testing/headless-browser/install-chromium-headless-shell.sh`, or point `ORCA_PLAYWRIGHT_EXECUTABLE_PATH` at a local Chromium/Chrome binary.

## Release Verification and Key Rotation

Every official release manifest (`release-manifest.json`, carrying a strictly monotonic `releaseSeq` and SHA-256 checksums for all four platform bundles) is signed offline by the repository owner using a passphrase-protected Ed25519 key (`release-manifest.sig.json`), and also includes GitHub build provenance attestations.

The pinned Ed25519 public key lives at `apps/cli/src/release/release-signing.pub.pem`. Before the owner generates and commits this public key, both the release workflow and runtime signature verification refuse to proceed.

### Verifying the Public Key Fingerprint

Compute the SHA-256 fingerprint of the DER-encoded SPKI public key directly with OpenSSL (or run `pnpm run release:fingerprint` in a checkout):

```bash
# Linux
openssl pkey -pubin -in apps/cli/src/release/release-signing.pub.pem -outform DER | sha256sum

# macOS
openssl pkey -pubin -in apps/cli/src/release/release-signing.pub.pem -outform DER | shasum -a 256
```

Compare the resulting 64-character hex digest against `keyFingerprint` in `release-manifest.sig.json` and the fingerprint announced on the official GitHub Release page. If you have the GitHub CLI (`gh`) installed, you can additionally verify the build provenance attestation of any release archive with:

```bash
gh attestation verify orca-board-v<version>-<target>.tar.gz --repo ng-organization/orca-board
```

### If the Signing Key Is Lost or Compromised

If the owner's offline signing key is lost or suspected of compromise:

1. The owner generates a fresh passphrase-protected Ed25519 key pair (`pnpm run release:keygen -- --force`) and commits the new public key to `apps/cli/src/release/release-signing.pub.pem` with a public key-rotation notice and the new fingerprint.
2. Existing installations still pin the old public key and will automatically reject future releases signed with the new key.
3. People who already installed `orca-board` should verify the new public key fingerprint out of band, uninstall first (`orca uninstall`), and perform a fresh install of the rotated release with `--expected-key-fingerprint`; subsequent `orca upgrade` runs will trust the new pinned key.

## License

orca-board is licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only). See [LICENSE](LICENSE).

Bug reports and suggestions are welcome as GitHub issues. Pull requests from outside contributors are not accepted.
