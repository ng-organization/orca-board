#!/bin/sh
set -eu
umask 022

PUB_KEY_REL="apps/cli/src/release/release-signing.pub.pem"
WORK_TMP=""
die() { printf 'orca-board install error: %s\n' "$*" >&2; exit 1; }
cleanup_tmp() { [ -n "$WORK_TMP" ] && [ -d "$WORK_TMP" ] && rm -rf "$WORK_TMP" || true; }
trap 'cleanup_tmp' EXIT INT TERM HUP
usage() {
  printf 'Usage: sh install.sh [--base-url <url>] [--version <vX.Y.Z>] [--expected-key-fingerprint <hex>]\n'
  printf '       [--install-dir <dir>] [--bin-dir <dir>] [--no-setup] [-h|--help]\n'
}
is_abs() { [ -n "$1" ] && [ "${1#/}" != "$1" ]; }
trim_ws() { printf '%s' "$1" | awk '{ gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, ""); printf "%s", $0 }'; }
is_same_or_inside() { case "$1" in "$2"|"$2"/*) return 0 ;; *) return 1 ;; esac; }
paths_overlap() { is_same_or_inside "$1" "$2" || is_same_or_inside "$2" "$1"; }
canonical_path() {
  cp_cur="$1"; cp_tail=""
  is_abs "$cp_cur" || cp_cur="$(pwd -P)/$cp_cur"
  while [ ! -d "$cp_cur" ]; do
    cp_b="${cp_cur##*/}"; cp_p="${cp_cur%/*}"; [ -z "$cp_p" ] && cp_p="/"
    [ "$cp_p" = "$cp_cur" ] && break
    [ -n "$cp_b" ] && cp_tail="${cp_b}${cp_tail:+/$cp_tail}"; cp_cur="$cp_p"
  done
  cp_real="$cp_cur"
  [ -d "$cp_cur" ] && { cp_real=$(CDPATH= cd -P -- "$cp_cur" 2>/dev/null && pwd -P) || cp_real="$cp_cur"; }
  awk -v b="$cp_real" -v t="$cp_tail" 'BEGIN {
    f = (t != "") ? (b == "/" ? "/" t : b "/" t) : b; n = split(f, s, "/"); d = 0
    for (i = 1; i <= n; i++) if (s[i] == "..") { if (d > 0) d-- } else if (s[i] != "" && s[i] != ".") st[++d] = s[i]
    if (d == 0) printf "/"; else for (i = 1; i <= d; i++) printf "/%s", st[i]
  }'
}
BASE_URL=""; REQ_VERSION=""; EXPECTED_FP=""; INSTALL_DIR_ARG=""; BIN_DIR_ARG=""; NO_SETUP=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --no-setup) NO_SETUP=1; shift ;;
    --*=*) opt_p="$1"; shift; set -- "${opt_p%%=*}" "${opt_p#*=}" "$@" ;;
    --base-url|--version|--expected-key-fingerprint|--install-dir|--bin-dir)
      [ "$#" -ge 2 ] || die "Missing value for $1"
      case "$1" in
        --base-url) BASE_URL="$2" ;; --version) REQ_VERSION="$2" ;; --expected-key-fingerprint) EXPECTED_FP="$2" ;;
        --install-dir) INSTALL_DIR_ARG="$2" ;; --bin-dir) BIN_DIR_ARG="$2" ;;
      esac; shift 2 ;;
    *) die "Unknown option: $1" ;;
  esac
done
if [ -n "$EXPECTED_FP" ]; then
  EXPECTED_FP=$(printf '%s' "$EXPECTED_FP" | tr 'A-F' 'a-f')
  printf '%s\n' "$EXPECTED_FP" | grep -Eq '^[0-9a-f]{64}$' || die "Invalid --expected-key-fingerprint"
fi
OS_NAME=$(uname -s 2>/dev/null || printf ''); ARCH_NAME=$(uname -m 2>/dev/null || printf '')
case "${OS_NAME}:${ARCH_NAME}" in
  Darwin:arm64|Darwin:aarch64) TARGET="darwin-arm64" ;; Darwin:x86_64|Darwin:amd64) TARGET="darwin-x64" ;;
  Linux:x86_64|Linux:amd64) TARGET="linux-x64" ;; Linux:aarch64|Linux:arm64) TARGET="linux-arm64" ;;
  *) die "Unsupported platform: ${OS_NAME:-unknown}/${ARCH_NAME:-unknown}" ;;
esac
GH_HOST="github.com"; REPO_SLUG="${ORCA_RELEASE_REPO:-ng-organization/orca-board}"
REQ_CLEAN=""; REL_SUBPATH="latest/download"
if [ -n "$REQ_VERSION" ]; then
  REQ_CLEAN="${REQ_VERSION#v}"
  printf '%s\n' "$REQ_CLEAN" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' || die "Invalid --version"
  REL_SUBPATH="download/v${REQ_CLEAN}"
fi
[ -z "$BASE_URL" ] && BASE_URL="${ORCA_RELEASE_BASE_URL:-https://${GH_HOST}/${REPO_SLUG}/releases/${REL_SUBPATH}}"
while [ "$BASE_URL" != "${BASE_URL%/}" ]; do BASE_URL="${BASE_URL%/}"; done
case "$BASE_URL" in
  *'?'*|*'#'*|*' '*|*'	'*) die "Release URL must not contain query strings or whitespace" ;;
  https://?*|http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*) ;;
  http://localhost|http://localhost:*|http://localhost/*|'http://[::1]'|'http://[::1]:'*|'http://[::1]/'*) ;;
  *) die "Insecure --base-url '$BASE_URL' (HTTPS required except loopback)" ;;
esac
is_abs "${HOME:-}" || die "HOME must be an absolute path"
ORCA_HOME_TRIM=$(trim_ws "${ORCA_HOME:-}"); ORCA_ISO_TRIM=$(trim_ws "${ORCA_ISOLATED_RUN:-}")
[ -n "$ORCA_HOME_TRIM" ] && ! is_abs "$ORCA_HOME_TRIM" && ORCA_HOME_TRIM="$(pwd -P)/$ORCA_HOME_TRIM"
RAW_INSTALL_ROOT="${HOME%/}/.local/share/orca-board"
is_abs "${XDG_DATA_HOME:-}" && RAW_INSTALL_ROOT="${XDG_DATA_HOME%/}/orca-board"
[ -n "$ORCA_HOME_TRIM" ] && RAW_INSTALL_ROOT="${ORCA_HOME_TRIM%/}/install"
is_abs "${ORCA_INSTALL_ROOT:-}" && RAW_INSTALL_ROOT="$ORCA_INSTALL_ROOT"
[ -n "$INSTALL_DIR_ARG" ] && RAW_INSTALL_ROOT="$INSTALL_DIR_ARG"
RAW_BIN_DIR="${HOME%/}/.local/bin"
[ -n "$ORCA_HOME_TRIM" ] && RAW_BIN_DIR="${ORCA_HOME_TRIM%/}/bin"
[ -n "$BIN_DIR_ARG" ] && RAW_BIN_DIR="$BIN_DIR_ARG"
INSTALL_ROOT=$(canonical_path "$RAW_INSTALL_ROOT"); BIN_DIR=$(canonical_path "$RAW_BIN_DIR")
if [ -n "$ORCA_ISO_TRIM" ] || [ -n "$ORCA_HOME_TRIM" ]; then
  HOME_CANON=$(canonical_path "$HOME"); XDG_CANON="$HOME_CANON/.local/share"
  is_abs "${XDG_DATA_HOME:-}" && XDG_CANON=$(canonical_path "$XDG_DATA_HOME")
  for owner_dir in "$HOME_CANON/.local/share/orca-board" "$HOME_CANON/.local/share/orca-board-shims" \
    "$HOME_CANON/.config/orca-board" "$HOME_CANON/.local/state/orca-board" \
    "$XDG_CANON/orca-board" "$XDG_CANON/orca-board-shims"
  do
    if paths_overlap "$INSTALL_ROOT" "$owner_dir" || is_same_or_inside "$BIN_DIR" "$owner_dir"; then
      die "Refused in isolated run: target collides with protected directory ($owner_dir)"
    fi
  done
  OWNER_BIN="$HOME_CANON/.local/bin"
  if is_same_or_inside "$BIN_DIR" "$OWNER_BIN" || paths_overlap "$INSTALL_ROOT" "$OWNER_BIN"; then
    die "Refused in isolated run: launcher collides with $OWNER_BIN"
  fi
fi

fetch_file() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$2" "$1" || die "Failed to download $1"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1" || die "Failed to download $1"
  else die "Neither curl nor wget is available on PATH"; fi
}
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{ print tolower($1) }'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{ print tolower($1) }'
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | awk '{ print tolower($NF) }'
  else die "No SHA-256 tool found"; fi
}
scan_tar_entries() {
  ste_list="$WORK_TMP/tar-entries.txt"
  LC_ALL=C tar -tvzf "$1" >"$ste_list" || die "Failed to list tar archive entries"
  LC_ALL=C awk '
  BEGIN {
    c = 0; err = 0; p = "[rwxstST-]"; p9 = p p p p p p p p p; d2 = "[0-9][0-9]"; d4 = d2 d2
    m_re = "^[-dl]" p9 "[+@.]?[ ]+"; t_re = "(" d4 "|" d2 ":" d2 "(:" d2 ")?)[ ]+"
    gnu_re = m_re "[^ ]+[ ]+[0-9]+[ ]+" d4 "-" d2 "-" d2 "[ ]+" t_re
    bsd_re = m_re "[0-9]+[ ]+[^ ]+[ ]+[^ ]+[ ]+[0-9]+[ ]+[A-Z][a-z][a-z][ ]+[0-9]+[ ]+" t_re
  }
  {
    k = substr($0, 1, 1); line = $0
    if ((k != "-" && k != "d" && k != "l") || (!sub(gnu_re, "", line) && !sub(bsd_re, "", line))) { err = 12; exit 12 }
    lt = ""; rp = line
    if (k == "l") {
      idx = index(line, " -> "); if (idx <= 1) { err = 13; exit 13 }
      rp = substr(line, 1, idx - 1); lt = substr(line, idx + 4)
      if (lt == "" || index(lt, " -> ") > 0) { err = 13; exit 13 }
    } else if (index(line, " link to ") > 0) { err = 11; exit 11 }
    if (rp == "" || substr(rp, 1, 1) == "/" || index(rp, "\\") > 0) { err = 14; exit 14 }
    n = split(rp, s, "/"); norm = ""
    for (i = 1; i <= n; i++) {
      if (s[i] == "..") { err = 15; exit 15 }
      if (s[i] != "" && s[i] != ".") norm = (norm == "") ? s[i] : (norm "/" s[i])
    }
    if (norm == "") { if (k != "d") { err = 16; exit 16 }; norm = "." }
    key = tolower(norm); if (key in seen) { err = 17; exit 17 }
    seen[key] = k; if (k != "d") nondir[key] = 1; if (k == "l") syms[key] = lt
    c++; en[c] = norm; ek[c] = k; el[c] = lt
  }
  END {
    if (err != 0) exit err
    if (c == 0) exit 18
    for (i = 1; i <= c; i++) {
      np = en[i]; lt = el[i]
      if (np != ".") {
        m = split(np, p_arr, "/"); pref = ""
        for (j = 1; j < m; j++) {
          pref = (pref == "") ? p_arr[j] : (pref "/" p_arr[j])
          if ((tolower(pref) in syms) || (tolower(pref) in nondir)) exit 19
        }
      }
      if (ek[i] == "l") {
        if (lt == "" || substr(lt, 1, 1) == "/" || index(lt, "\\") > 0) exit 20
        m = split(np, pp, "/"); d = 0; for (j = 1; j < m; j++) st[++d] = pp[j]
        ln = split(lt, ls, "/")
        for (j = 1; j <= ln; j++) {
          if (ls[j] == "" || ls[j] == ".") continue
          if (ls[j] == "..") { if (d == 0) exit 21; d-- }
          else {
            st[++d] = ls[j]; sp = st[1]; for (u = 2; u <= d; u++) sp = sp "/" st[u]
            if (tolower(sp) in syms) exit 22
          }
        }
      }
    }
  }' "$ste_list" || die "Refused archive containing unsafe, duplicate, or escaping entries"
}

WORK_TMP=$(mktemp -d "${TMPDIR:-/tmp}/orca-install.XXXXXX")
for asset in SHA256SUMS.txt release-manifest.json release-manifest.sig.json; do
  fetch_file "$BASE_URL/$asset" "$WORK_TMP/$asset"
done
SUM_INFO=$(awk -v target="$TARGET" -v req="$REQ_CLEAN" '
  NF == 0 { next }
  {
    sha = tolower($1); fn = $2; sub(/^\*/, "", fn)
    if (NF != 2 || length(sha) != 64 || sha !~ /^[0-9a-f]+$/) { err = 2; exit 2 }
    suf = "-" target ".tar.gz"; pref = "orca-board-v"
    if (index(fn, pref) == 1 && length(fn) > length(pref) + length(suf) &&
        substr(fn, length(fn) - length(suf) + 1) == suf) {
      ver = substr(fn, length(pref) + 1, length(fn) - length(pref) - length(suf))
      if (req != "" && ver != req) { err = 3; exit 3 }
      found++; found_sha = sha; found_fn = fn
    }
  }
  END { if (err != 0) exit err; if (found != 1) exit 5; printf "%s %s\n", found_sha, found_fn }
' "$WORK_TMP/SHA256SUMS.txt") || die "Failed to locate valid SHA-256 entry for $TARGET"
ARCHIVE_FILENAME="${SUM_INFO#* }"; ARCHIVE_PATH="$WORK_TMP/$ARCHIVE_FILENAME"
fetch_file "$BASE_URL/$ARCHIVE_FILENAME" "$ARCHIVE_PATH"
ACTUAL_SHA256=$(sha256_file "$ARCHIVE_PATH")
[ "$ACTUAL_SHA256" = "${SUM_INFO%% *}" ] || die "Archive SHA-256 mismatch"
scan_tar_entries "$ARCHIVE_PATH"
EXTRACTED_DIR="$WORK_TMP/extracted"; mkdir -p "$EXTRACTED_DIR" "$WORK_TMP/smoke-home"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACTED_DIR" || die "Failed to extract release archive"
[ -x "$EXTRACTED_DIR/bin/node" ] && [ -f "$EXTRACTED_DIR/release-metadata.json" ] &&
  [ -f "$EXTRACTED_DIR/app/$PUB_KEY_REL" ] || die "Extracted release archive incomplete"
VERIFY_NODE="$EXTRACTED_DIR/bin/node"; VERIFY_KEY="$EXTRACTED_DIR/app/$PUB_KEY_REL"
if [ -L "$INSTALL_ROOT/current" ] || [ -e "$INSTALL_ROOT/current" ]; then
  VERIFY_NODE="$INSTALL_ROOT/current/bin/node"; VERIFY_KEY="$INSTALL_ROOT/current/app/$PUB_KEY_REL"
  [ -x "$VERIFY_NODE" ] && [ -f "$VERIFY_KEY" ] || die "Existing install incomplete"
fi

cat >"$WORK_TMP/verify.mjs" <<'NODE_EOF'
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
const [keyP, manP, sigP, arcP, expSha, target, root, binDir, expFp, extDir, smokeHome] = process.argv.slice(2);
const check = (c, m) => { if (!c) { process.stderr.write(`orca-board verify error: ${m}\n`); process.exit(1); } };
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const isHex = (s) => typeof s === "string" && /^[0-9a-f]{64}$/iu.test(s);
const eqHex = (a, b) => isHex(a) && isHex(b) &&
  timingSafeEqual(Buffer.from(a.toLowerCase(), "hex"), Buffer.from(b.toLowerCase(), "hex"));
const writeAtomic = (dest, text, perm) => {
  fs.mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
  const tmp = `${dest}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: perm }); fs.chmodSync(tmp, perm); fs.renameSync(tmp, dest);
};
check(fs.existsSync(keyP) && !fs.lstatSync(keyP).isSymbolicLink() && fs.statSync(keyP).isFile(), "Key invalid");
const keyObj = createPublicKey(fs.readFileSync(keyP, "utf8"));
check(keyObj.type === "public" && keyObj.asymmetricKeyType === "ed25519", "Key must be Ed25519");
const fp = createHash("sha256").update(keyObj.export({ type: "spki", format: "der" })).digest("hex");
process.stdout.write(`Release public key SHA-256 fingerprint: ${fp}\n`);
check(!expFp || eqHex(fp, expFp), "Public key fingerprint mismatch");
const manText = fs.readFileSync(manP, "utf8");
const [man, sig] = [JSON.parse(manText), readJson(sigP)];
const manSha = createHash("sha256").update(Buffer.from(manText, "utf8")).digest("hex");
const sigBytes = Buffer.from(String(sig.signatureBase64 ?? ""), "base64");
const payload = Buffer.from(`orca-board-release-manifest-v1\n${manText}`, "utf8");
check(sig.schemaVersion === 1 && sig.algorithm === "ed25519" && eqHex(sig.keyFingerprint, fp), "Bad signature header");
check(eqHex(sig.manifestSha256, manSha) && verify(null, payload, keyObj, sigBytes), "Ed25519 verification failed");
const semverRe = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
const art = Array.isArray(man.artifacts) ? man.artifacts.find((a) => a && a.target === target) : null;
check(man.schemaVersion === 1 && semverRe.test(String(man.version ?? "")), "Invalid manifest version");
check(man.tag === `v${man.version}` && Number.isInteger(man.releaseSeq) && man.releaseSeq >= 1 && art, "Bad manifest");
check(art.filename === `orca-board-v${man.version}-${target}.tar.gz`, "Artifact filename mismatch");
check(eqHex(art.sha256, expSha) && art.sizeBytes === fs.statSync(arcP).size, "Artifact digest or size mismatch");
let [installedSeq, prevVer] = [0, ""];
const [recP, curP] = [join(root, "install-receipt.json"), join(root, "current")];
const [curMetaP, hasCur] = [join(curP, "release-metadata.json"), fs.existsSync(curP)];
for (const p of [recP, curMetaP]) {
  if (!fs.existsSync(p)) continue;
  const d = readJson(p);
  installedSeq = Math.max(installedSeq, d.releaseSeq ?? 0, d.lastOfficialReleaseSeq ?? 0);
  if (!prevVer && typeof d.version === "string") prevVer = d.version;
}
check(!hasCur || fs.existsSync(recP) || fs.existsSync(curMetaP), "Existing install missing metadata");
check(!hasCur || man.releaseSeq >= installedSeq, `Downgrade refused (${man.releaseSeq} < ${installedSeq})`);
const meta = readJson(join(extDir, "release-metadata.json"));
check(meta.version === man.version && meta.releaseSeq === man.releaseSeq && meta.target === target, "Meta mismatch");
execFileSync(join(extDir, "bin/node"), [join(extDir, "app/apps/cli/src/bin.ts"), "--version"], {
  env: { PATH: "/usr/bin:/bin", HOME: smokeHome, ORCA_HOME: join(smokeHome, "orca") }, stdio: "ignore",
});
const validId = typeof meta.buildId === "string" && /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/u.test(meta.buildId);
const html = validId ? "" : fs.readFileSync(join(extDir, "app/apps/board/dist/index.html"), "utf8");
const buildId = validId ? meta.buildId : `dist-${createHash("sha256").update(html).digest("hex").slice(0, 12)}`;
const tag = `${process.pid}-${randomBytes(4).toString("hex")}`;
fs.mkdirSync(join(root, "versions"), { recursive: true, mode: 0o755 });
fs.mkdirSync(join(root, "staging"), { recursive: true, mode: 0o755 });
const [sDir, fDir, oDir] = [
  join(root, "staging", `s-${tag}`), join(root, "versions", man.version), join(root, "staging", `o-${tag}`),
];
try {
  try { fs.renameSync(extDir, sDir); } catch { fs.cpSync(extDir, sDir, { recursive: true, verbatimSymlinks: true }); }
  if (fs.existsSync(fDir)) {
    fs.renameSync(fDir, oDir);
    try { fs.renameSync(sDir, fDir); } catch (err) { fs.renameSync(oDir, fDir); throw err; }
    fs.rmSync(oDir, { recursive: true, force: true });
  } else fs.renameSync(sDir, fDir);
  const tmpLink = join(root, `.current.tmp-${tag}`);
  fs.symlinkSync(join("versions", man.version), tmpLink); fs.renameSync(tmpLink, curP);
  const sq = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  const lPath = join(binDir, "orca");
  writeAtomic(lPath, [
    "#!/bin/sh", "set -eu", `ORCA_INSTALL_ROOT=${sq(root)}`, "export ORCA_INSTALL_ROOT",
    `exec ${sq(join(curP, "bin/node"))} ${sq(join(curP, "app/apps/cli/src/bin.ts"))} "$@"`, "",
  ].join("\n"), 0o755);
  writeAtomic(recP, `${JSON.stringify({
    installMethod: "official-script", version: man.version, releaseSeq: man.releaseSeq, buildId,
    installedAt: new Date().toISOString(), lastOfficialReleaseSeq: Math.max(installedSeq, man.releaseSeq),
    ...(prevVer && prevVer !== man.version ? { previousVersion: prevVer } : {}), launcherPath: lPath,
  }, null, 2)}\n`, 0o644);
} finally {
  fs.rmSync(sDir, { recursive: true, force: true }); fs.rmSync(oDir, { recursive: true, force: true });
}
NODE_EOF
"$VERIFY_NODE" "$WORK_TMP/verify.mjs" "$VERIFY_KEY" \
  "$WORK_TMP/release-manifest.json" "$WORK_TMP/release-manifest.sig.json" \
  "$ARCHIVE_PATH" "$ACTUAL_SHA256" "$TARGET" "$INSTALL_ROOT" "$BIN_DIR" "$EXPECTED_FP" \
  "$EXTRACTED_DIR" "$WORK_TMP/smoke-home"
case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *) printf 'Note: add %s to your PATH: export PATH="%s:$PATH"\n' "$BIN_DIR" "$BIN_DIR" ;;
esac
[ "$NO_SETUP" -eq 0 ] && printf 'Installed to %s. Next step: run "%s/orca setup".\n' "$INSTALL_ROOT" "$BIN_DIR" || true
