#!/bin/sh
set -eu
umask 022

PUB_KEY_REL="apps/cli/src/release/release-signing.pub.pem"
WORK_TMP=""
die() {
  printf 'orca-board install error: %s\n' "$*" >&2
  exit 1
}
cleanup_tmp() {
  [ -n "$WORK_TMP" ] && [ -d "$WORK_TMP" ] && rm -rf "$WORK_TMP" || true
}
trap 'cleanup_tmp' EXIT
trap 'cleanup_tmp; exit 130' INT
trap 'cleanup_tmp; exit 143' TERM
trap 'cleanup_tmp; exit 129' HUP

usage() {
  printf 'Usage: sh install.sh [--base-url <url>] [--version <vX.Y.Z>] [--expected-key-fingerprint <hex>]\n'
  printf '       [--install-dir <dir>] [--bin-dir <dir>] [--no-setup] [-h|--help]\n'
}
is_abs() { [ -n "$1" ] && [ "${1#/}" != "$1" ]; }
trim_ws() {
  printf '%s' "$1" | awk '{ gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, ""); printf "%s", $0 }'
}
is_same_or_inside() {
  case "$1" in
    "$2"|"$2"/*) return 0 ;;
    *) return 1 ;;
  esac
}
paths_overlap() { is_same_or_inside "$1" "$2" || is_same_or_inside "$2" "$1"; }
is_loopback_url() {
  case "$1" in
    http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*) return 0 ;;
    http://localhost|http://localhost:*|http://localhost/*) return 0 ;;
    'http://[::1]'|'http://[::1]:'*|'http://[::1]/'*) return 0 ;;
    *) return 1 ;;
  esac
}

canonical_path() {
  cp_cur="$1"
  cp_tail=""
  is_abs "$cp_cur" || cp_cur="$(pwd -P)/$cp_cur"
  while [ ! -d "$cp_cur" ]; do
    cp_b="${cp_cur##*/}"
    cp_p="${cp_cur%/*}"
    [ -z "$cp_p" ] && cp_p="/"
    [ "$cp_p" = "$cp_cur" ] && break
    [ -n "$cp_b" ] && cp_tail="${cp_b}${cp_tail:+/$cp_tail}"
    cp_cur="$cp_p"
  done
  cp_real="$cp_cur"
  [ -d "$cp_cur" ] && { cp_real=$(CDPATH= cd -P -- "$cp_cur" 2>/dev/null && pwd -P) || cp_real="$cp_cur"; }
  CP_BASE="$cp_real" CP_TAIL="$cp_tail" awk 'BEGIN {
    b = ENVIRON["CP_BASE"]
    t = ENVIRON["CP_TAIL"]
    f = (t != "") ? (b == "/" ? "/" t : b "/" t) : b
    n = split(f, s, "/")
    d = 0
    for (i = 1; i <= n; i++) {
      if (s[i] == "..") {
        if (d > 0) d--
      } else if (s[i] != "" && s[i] != ".") {
        st[++d] = s[i]
      }
    }
    if (d == 0) printf "/"
    else for (i = 1; i <= d; i++) printf "/%s", st[i]
  }'
}

resolve_real_home() {
  rh_user=$(id -un 2>/dev/null || printf '')
  printf '%s\n' "$rh_user" | grep -Eq '^[A-Za-z0-9._-]+$' || return 0
  rh_val=""
  if command -v getent >/dev/null 2>&1; then
    rh_val=$(getent passwd "$rh_user" 2>/dev/null | awk -F: 'NR == 1 { print $6 }' || printf '')
  fi
  if [ -z "$rh_val" ] && command -v dscl >/dev/null 2>&1; then
    rh_val=$(dscl . -read "/Users/$rh_user" NFSHomeDirectory 2>/dev/null |
      awk '/^NFSHomeDirectory:/ { sub(/^NFSHomeDirectory:[ \t]*/, ""); print; exit }' || printf '')
  fi
  if [ -z "$rh_val" ] && [ -r /etc/passwd ]; then
    rh_val=$(RH_USER="$rh_user" awk -F: '$1 == ENVIRON["RH_USER"] { print $6; exit }' /etc/passwd || printf '')
  fi
  is_abs "$rh_val" && printf '%s' "$rh_val" || true
}

check_owner_dir_collisions() {
  cod_home="$1"
  cod_xdg="$2"
  for owner_dir in \
    "$cod_home/.local/share/orca-board" \
    "$cod_home/.local/share/orca-board-shims" \
    "$cod_home/.config/orca-board" \
    "$cod_home/.local/state/orca-board" \
    "$cod_xdg/orca-board" \
    "$cod_xdg/orca-board-shims"
  do
    if paths_overlap "$INSTALL_ROOT" "$owner_dir" || is_same_or_inside "$BIN_DIR" "$owner_dir"; then
      die "Refused in isolated run: target collides with protected directory ($owner_dir)"
    fi
  done
  cod_bin="$cod_home/.local/bin"
  if is_same_or_inside "$BIN_DIR" "$cod_bin" || paths_overlap "$INSTALL_ROOT" "$cod_bin"; then
    die "Refused in isolated run: launcher collides with $cod_bin"
  fi
}

fetch_file() {
  if command -v curl >/dev/null 2>&1; then
    if is_loopback_url "$1"; then
      curl -fsSL -o "$2" "$1" || die "Failed to download $1"
    else
      curl -fsSL --proto '=https' --proto-redir '=https' -o "$2" "$1" || die "Failed to download $1"
    fi
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1" || die "Failed to download $1"
  else
    die "Neither curl nor wget is available on PATH"
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print tolower($1) }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print tolower($1) }'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{ print tolower($NF) }'
  else
    die "No SHA-256 tool found"
  fi
}

decode_base64() {
  if command -v openssl >/dev/null 2>&1; then
    openssl base64 -d -A
  elif printf 'AA==' | base64 -d >/dev/null 2>&1; then
    base64 -d
  elif printf 'AA==' | base64 -D >/dev/null 2>&1; then
    base64 -D
  else
    die "No base64 decoder found"
  fi
}

compute_pem_spki_fingerprint() {
  cp_key="$1"
  [ -f "$cp_key" ] && [ ! -L "$cp_key" ] || die "Public key file is missing or invalid"
  cp_b64=$(awk '
    { sub(/\r$/, "") }
    /^-----BEGIN PUBLIC KEY-----$/ {
      if (seen || in_pem) exit 2
      in_pem = 1
      seen = 1
      next
    }
    /^-----END PUBLIC KEY-----$/ {
      if (!in_pem) exit 2
      in_pem = 0
      end_seen = 1
      next
    }
    in_pem {
      gsub(/[ \t]+/, "")
      if ($0 !~ /^[A-Za-z0-9+\/=]*$/) exit 2
      printf "%s", $0
      next
    }
    /[^ \t]/ { exit 2 }
    END {
      if (in_pem || !end_seen) exit 1
    }
  ' "$cp_key") || die "Failed to parse SPKI public key PEM"
  [ -n "$cp_b64" ] || die "Public key PEM body is empty"
  cp_der="$WORK_TMP/verify-key.der"
  printf '%s\n' "$cp_b64" | decode_base64 >"$cp_der" || die "Failed to decode public key PEM"
  [ -s "$cp_der" ] || die "Decoded public key DER is empty"
  cp_fp=$(sha256_file "$cp_der")
  printf '%s\n' "$cp_fp" | grep -Eq '^[0-9a-f]{64}$' || die "Invalid computed public key fingerprint"
  printf '%s' "$cp_fp"
}

is_outside_extracted() {
  ioe_bin="$1"
  [ -n "$ioe_bin" ] && [ -x "$ioe_bin" ] || return 1
  ioe_canon=$(canonical_path "$ioe_bin")
  if is_same_or_inside "$ioe_canon" "$EXTRACTED_CANON" || is_same_or_inside "$ioe_canon" "$WORK_TMP_CANON"; then
    return 1
  fi
  return 0
}

probe_host_node() {
  phn_bin=$(command -v node 2>/dev/null || printf '')
  is_outside_extracted "$phn_bin" || return 1
  "$phn_bin" -e '
    import("node:crypto")
      .then((c) => {
        if (typeof c.verify !== "function" || typeof c.createPublicKey !== "function") {
          process.exit(1);
        }
      })
      .catch(() => process.exit(1));
  ' >/dev/null 2>&1 || return 1
  printf '%s' "$phn_bin"
}

probe_host_openssl_ed25519() {
  pho_bin=$(command -v openssl 2>/dev/null || printf '')
  is_outside_extracted "$pho_bin" || return 1
  pho_dir="$WORK_TMP/openssl-probe"
  mkdir -p "$pho_dir"
  printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' \
    'MCowBQYDK2VwAyEAa903v/UJe1wsEI2c9agfff8Qm1ONEuApvmbJNvs6v/I=' >"$pho_dir/pub.pem"
  printf 'ed25519-probe' >"$pho_dir/msg"
  printf '%s\n' \
    'GeYyldxABBoyQu6/O9C0dQVrW19oQBB2x9yYV7AKcag1hK5TD7t7zULEbyxSQuuYQy2UFZv+UPghoJtuz9mDDA==' |
    decode_base64 >"$pho_dir/sig.bin" || { rm -rf "$pho_dir"; return 1; }
  if "$pho_bin" pkeyutl -verify -pubin -inkey "$pho_dir/pub.pem" -rawin \
    -in "$pho_dir/msg" -sigfile "$pho_dir/sig.bin" >/dev/null 2>&1
  then
    rm -rf "$pho_dir"
    printf '%s' "$pho_bin"
    return 0
  fi
  rm -rf "$pho_dir"
  return 1
}

compact_json() {
  awk '
    { buf = buf $0 }
    END {
      n = length(buf); in_s = 0; esc = 0; out = ""
      for (i = 1; i <= n; i++) {
        c = substr(buf, i, 1)
        if (in_s) {
          out = out c
          if (esc) esc = 0
          else if (c == "\\") esc = 1
          else if (c == "\"") in_s = 0
        } else {
          if (c == "\"") { in_s = 1; out = out c }
          else if (c !~ /[ \t\r\n]/) out = out c
        }
      }
      if (in_s) exit 2
      printf "%s", out
    }
  ' "$1"
}

verify_manifest_with_openssl() {
  vmo_openssl="$1"
  vmo_key="$2"
  vmo_man="$3"
  vmo_sig="$4"
  vmo_arc="$5"
  vmo_exp_sha="$6"
  vmo_exp_fp="$7"
  vmo_target="$8"
  vmo_arc_fn="$9"

  "$vmo_openssl" pkey -pubin -in "$vmo_key" -text -noout 2>/dev/null | grep -qi 'ed25519' ||
    die "Release public key must be Ed25519"

  vmo_sig_compact=$(compact_json "$vmo_sig") || die "Failed to parse release-manifest.sig.json"
  vmo_sig_fields=$(VMO_JSON="$vmo_sig_compact" awk 'BEGIN {
      out = ENVIRON["VMO_JSON"]
      if (!match(out, /"schemaVersion":[0-9]+/)) exit 3
      sv = substr(out, RSTART + 16, RLENGTH - 16)
      if (!match(out, /"algorithm":"[^"]*"/)) exit 3
      alg = substr(out, RSTART + 13, RLENGTH - 14)
      if (!match(out, /"keyFingerprint":"[^"]*"/)) exit 3
      kfp = tolower(substr(out, RSTART + 18, RLENGTH - 19))
      if (!match(out, /"manifestSha256":"[^"]*"/)) exit 3
      msha = tolower(substr(out, RSTART + 18, RLENGTH - 19))
      if (!match(out, /"signatureBase64":"[^"]*"/)) exit 3
      sb64 = substr(out, RSTART + 19, RLENGTH - 20)
      printf "%s\t%s\t%s\t%s\t%s\n", sv, alg, kfp, msha, sb64
    }') || die "Failed to parse release-manifest.sig.json"

  vmo_sv=$(printf '%s' "$vmo_sig_fields" | cut -f1)
  vmo_alg=$(printf '%s' "$vmo_sig_fields" | cut -f2)
  vmo_kfp=$(printf '%s' "$vmo_sig_fields" | cut -f3)
  vmo_msha=$(printf '%s' "$vmo_sig_fields" | cut -f4)
  vmo_sb64=$(printf '%s' "$vmo_sig_fields" | cut -f5)

  [ "$vmo_sv" = "1" ] && [ "$vmo_alg" = "ed25519" ] || die "Invalid signature header"
  [ "$vmo_kfp" = "$vmo_exp_fp" ] || die "Signature keyFingerprint mismatch"
  vmo_actual_msha=$(sha256_file "$vmo_man")
  [ "$vmo_msha" = "$vmo_actual_msha" ] || die "Signature manifestSha256 mismatch"
  printf '%s\n' "$vmo_sb64" | grep -Eq '^[A-Za-z0-9+/]{86}==$' || die "Invalid Ed25519 signature encoding"

  vmo_sig_bin="$WORK_TMP/manifest.sig.bin"
  printf '%s\n' "$vmo_sb64" | decode_base64 >"$vmo_sig_bin" || die "Failed to decode Ed25519 signature"
  vmo_sig_len=$(wc -c <"$vmo_sig_bin" | tr -d ' \t\r\n')
  [ "$vmo_sig_len" = "64" ] || die "Invalid Ed25519 signature length"

  vmo_payload="$WORK_TMP/manifest.payload"
  printf 'orca-board-release-manifest-v1\n' >"$vmo_payload"
  cat "$vmo_man" >>"$vmo_payload"
  "$vmo_openssl" pkeyutl -verify -pubin -inkey "$vmo_key" -rawin \
    -in "$vmo_payload" -sigfile "$vmo_sig_bin" >/dev/null 2>&1 ||
    die "Ed25519 verification failed"

  vmo_man_compact=$(compact_json "$vmo_man") || die "Failed to parse release-manifest.json"
  vmo_man_fields=$(VMO_JSON="$vmo_man_compact" VMO_TARGET="$vmo_target" awk 'BEGIN {
      out = ENVIRON["VMO_JSON"]
      if (!match(out, /"schemaVersion":[0-9]+/)) exit 3
      sv = substr(out, RSTART + 16, RLENGTH - 16)
      if (!match(out, /"version":"[^"]*"/)) exit 3
      ver = substr(out, RSTART + 11, RLENGTH - 12)
      if (!match(out, /"tag":"[^"]*"/)) exit 3
      tag = substr(out, RSTART + 7, RLENGTH - 8)
      if (!match(out, /"releaseSeq":[0-9]+/)) exit 3
      rseq = substr(out, RSTART + 13, RLENGTH - 13)
      if (!match(out, /"artifacts":\[/)) exit 3
      rest = substr(out, RSTART + RLENGTH)
      if (!match(rest, /\]/)) exit 3
      arr = substr(rest, 1, RSTART - 1)
      tgt = ENVIRON["VMO_TARGET"]
      found = 0; fn = ""; sha = ""; sz = ""
      while (match(arr, /\{[^}]*\}/)) {
        obj = substr(arr, RSTART, RLENGTH)
        arr = substr(arr, RSTART + RLENGTH)
        if (index(obj, "\"target\":\"" tgt "\"") > 0) {
          found++
          if (match(obj, /"filename":"[^"]*"/)) fn = substr(obj, RSTART + 12, RLENGTH - 13)
          if (match(obj, /"sha256":"[^"]*"/)) sha = tolower(substr(obj, RSTART + 10, RLENGTH - 11))
          if (match(obj, /"sizeBytes":[0-9]+/)) sz = substr(obj, RSTART + 12, RLENGTH - 12)
        }
      }
      if (found != 1) exit 4
      printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\n", sv, ver, tag, rseq, fn, sha, sz
    }') || die "Failed to parse release-manifest.json"

  vmo_msv=$(printf '%s' "$vmo_man_fields" | cut -f1)
  vmo_ver=$(printf '%s' "$vmo_man_fields" | cut -f2)
  vmo_tag=$(printf '%s' "$vmo_man_fields" | cut -f3)
  vmo_rseq=$(printf '%s' "$vmo_man_fields" | cut -f4)
  vmo_fn=$(printf '%s' "$vmo_man_fields" | cut -f5)
  vmo_sha=$(printf '%s' "$vmo_man_fields" | cut -f6)
  vmo_sz=$(printf '%s' "$vmo_man_fields" | cut -f7)

  [ "$vmo_msv" = "1" ] || die "Invalid manifest schemaVersion"
  printf '%s\n' "$vmo_ver" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' ||
    die "Invalid manifest version"
  [ "$vmo_tag" = "v$vmo_ver" ] || die "Invalid manifest tag"
  [ "$vmo_rseq" -ge 1 ] 2>/dev/null || die "Invalid manifest releaseSeq"
  [ "$vmo_fn" = "orca-board-v${vmo_ver}-${vmo_target}.tar.gz" ] && [ "$vmo_fn" = "$vmo_arc_fn" ] ||
    die "Artifact filename mismatch"
  [ "$vmo_sha" = "$vmo_exp_sha" ] || die "Artifact digest mismatch"
  vmo_actual_sz=$(wc -c <"$vmo_arc" | tr -d ' \t\r\n')
  [ "$vmo_sz" = "$vmo_actual_sz" ] || die "Artifact size mismatch"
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

BASE_URL=""
REQ_VERSION=""
EXPECTED_FP=""
INSTALL_DIR_ARG=""
BIN_DIR_ARG=""
NO_SETUP=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --no-setup) NO_SETUP=1; shift ;;
    --*=*) opt_p="$1"; shift; set -- "${opt_p%%=*}" "${opt_p#*=}" "$@" ;;
    --base-url|--version|--expected-key-fingerprint|--install-dir|--bin-dir)
      [ "$#" -ge 2 ] || die "Missing value for $1"
      case "$1" in
        --base-url) BASE_URL="$2" ;;
        --version) REQ_VERSION="$2" ;;
        --expected-key-fingerprint) EXPECTED_FP="$2" ;;
        --install-dir) INSTALL_DIR_ARG="$2" ;;
        --bin-dir) BIN_DIR_ARG="$2" ;;
      esac
      shift 2
      ;;
    *) die "Unknown option: $1" ;;
  esac
done

if [ -n "$EXPECTED_FP" ]; then
  EXPECTED_FP=$(printf '%s' "$EXPECTED_FP" | tr 'A-F' 'a-f')
  printf '%s\n' "$EXPECTED_FP" | grep -Eq '^[0-9a-f]{64}$' || die "Invalid --expected-key-fingerprint"
fi

OS_NAME=$(uname -s 2>/dev/null || printf '')
ARCH_NAME=$(uname -m 2>/dev/null || printf '')
case "${OS_NAME}:${ARCH_NAME}" in
  Darwin:arm64|Darwin:aarch64) TARGET="darwin-arm64" ;;
  Darwin:x86_64|Darwin:amd64) TARGET="darwin-x64" ;;
  Linux:x86_64|Linux:amd64) TARGET="linux-x64" ;;
  Linux:aarch64|Linux:arm64) TARGET="linux-arm64" ;;
  *) die "Unsupported platform: ${OS_NAME:-unknown}/${ARCH_NAME:-unknown}" ;;
esac

GH_HOST="github.com"
REPO_SLUG="${ORCA_RELEASE_REPO:-ng-organization/orca-board}"
REQ_CLEAN=""
REL_SUBPATH="latest/download"
if [ -n "$REQ_VERSION" ]; then
  REQ_CLEAN="${REQ_VERSION#v}"
  printf '%s\n' "$REQ_CLEAN" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' ||
    die "Invalid --version"
  REL_SUBPATH="download/v${REQ_CLEAN}"
fi
[ -z "$BASE_URL" ] && BASE_URL="${ORCA_RELEASE_BASE_URL:-https://${GH_HOST}/${REPO_SLUG}/releases/${REL_SUBPATH}}"
while [ "$BASE_URL" != "${BASE_URL%/}" ]; do BASE_URL="${BASE_URL%/}"; done
case "$BASE_URL" in
  *'?'*|*'#'*|*' '*|*'	'*) die "Release URL must not contain query strings or whitespace" ;;
  https://?*) ;;
  *) is_loopback_url "$BASE_URL" || die "Insecure --base-url '$BASE_URL' (HTTPS required except loopback)" ;;
esac

is_abs "${HOME:-}" || die "HOME must be an absolute path"
ORCA_HOME_TRIM=$(trim_ws "${ORCA_HOME:-}")
ORCA_ISO_TRIM=$(trim_ws "${ORCA_ISOLATED_RUN:-}")
[ -n "$ORCA_HOME_TRIM" ] && ! is_abs "$ORCA_HOME_TRIM" && ORCA_HOME_TRIM="$(pwd -P)/$ORCA_HOME_TRIM"

RAW_INSTALL_ROOT="${HOME%/}/.local/share/orca-board"
is_abs "${XDG_DATA_HOME:-}" && RAW_INSTALL_ROOT="${XDG_DATA_HOME%/}/orca-board"
[ -n "$ORCA_HOME_TRIM" ] && RAW_INSTALL_ROOT="${ORCA_HOME_TRIM%/}/install"
is_abs "${ORCA_INSTALL_ROOT:-}" && RAW_INSTALL_ROOT="$ORCA_INSTALL_ROOT"
[ -n "$INSTALL_DIR_ARG" ] && RAW_INSTALL_ROOT="$INSTALL_DIR_ARG"

RAW_BIN_DIR="${HOME%/}/.local/bin"
[ -n "$ORCA_HOME_TRIM" ] && RAW_BIN_DIR="${ORCA_HOME_TRIM%/}/bin"
[ -n "$BIN_DIR_ARG" ] && RAW_BIN_DIR="$BIN_DIR_ARG"

INSTALL_ROOT=$(canonical_path "$RAW_INSTALL_ROOT")
BIN_DIR=$(canonical_path "$RAW_BIN_DIR")
if [ -n "$ORCA_ISO_TRIM" ] || [ -n "$ORCA_HOME_TRIM" ]; then
  HOME_CANON=$(canonical_path "$HOME")
  XDG_CANON="$HOME_CANON/.local/share"
  is_abs "${XDG_DATA_HOME:-}" && XDG_CANON=$(canonical_path "$XDG_DATA_HOME")
  check_owner_dir_collisions "$HOME_CANON" "$XDG_CANON"
  REAL_HOME=$(resolve_real_home)
  if [ -n "$REAL_HOME" ]; then
    REAL_HOME_CANON=$(canonical_path "$REAL_HOME")
    if [ "$REAL_HOME_CANON" != "$HOME_CANON" ]; then
      check_owner_dir_collisions "$REAL_HOME_CANON" "$REAL_HOME_CANON/.local/share"
    fi
  fi
fi

WORK_TMP=$(mktemp -d "${TMPDIR:-/tmp}/orca-install.XXXXXX")
WORK_TMP_CANON=$(canonical_path "$WORK_TMP")
for asset in SHA256SUMS.txt release-manifest.json release-manifest.sig.json; do
  fetch_file "$BASE_URL/$asset" "$WORK_TMP/$asset"
done

SUM_INFO=$(SUM_TARGET="$TARGET" SUM_REQ="$REQ_CLEAN" awk '
  NF == 0 { next }
  {
    target = ENVIRON["SUM_TARGET"]
    req = ENVIRON["SUM_REQ"]
    sha = tolower($1)
    fn = $2
    sub(/^\*/, "", fn)
    if (NF != 2 || length(sha) != 64 || sha !~ /^[0-9a-f]+$/) { err = 2; exit 2 }
    suf = "-" target ".tar.gz"
    pref = "orca-board-v"
    if (index(fn, pref) == 1 && length(fn) > length(pref) + length(suf) &&
        substr(fn, length(fn) - length(suf) + 1) == suf) {
      ver = substr(fn, length(pref) + 1, length(fn) - length(pref) - length(suf))
      if (ver !~ /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)([.-][0-9A-Za-z.-]+)?$/) {
        err = 4; exit 4
      }
      if (req != "" && ver != req) { err = 3; exit 3 }
      found++
      found_sha = sha
      found_fn = fn
    }
  }
  END {
    if (err != 0) exit err
    if (found != 1) exit 5
    printf "%s %s\n", found_sha, found_fn
  }
' "$WORK_TMP/SHA256SUMS.txt") || die "Failed to locate valid SHA-256 entry for $TARGET"

ARCHIVE_FILENAME="${SUM_INFO#* }"
ARCHIVE_PATH="$WORK_TMP/$ARCHIVE_FILENAME"
fetch_file "$BASE_URL/$ARCHIVE_FILENAME" "$ARCHIVE_PATH"
ACTUAL_SHA256=$(sha256_file "$ARCHIVE_PATH")
[ "$ACTUAL_SHA256" = "${SUM_INFO%% *}" ] || die "Archive SHA-256 mismatch"
scan_tar_entries "$ARCHIVE_PATH"

EXTRACTED_DIR="$WORK_TMP/extracted"
mkdir -p "$EXTRACTED_DIR" "$WORK_TMP/smoke-home"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACTED_DIR" || die "Failed to extract release archive"
EXTRACTED_CANON=$(canonical_path "$EXTRACTED_DIR")
[ -x "$EXTRACTED_DIR/bin/node" ] && [ -f "$EXTRACTED_DIR/release-metadata.json" ] &&
  [ -f "$EXTRACTED_DIR/app/$PUB_KEY_REL" ] || die "Extracted release archive incomplete"

IS_REINSTALL=0
VERIFY_NODE="$EXTRACTED_DIR/bin/node"
VERIFY_KEY="$EXTRACTED_DIR/app/$PUB_KEY_REL"
if [ -L "$INSTALL_ROOT/current" ] || [ -e "$INSTALL_ROOT/current" ]; then
  IS_REINSTALL=1
  VERIFY_NODE="$INSTALL_ROOT/current/bin/node"
  VERIFY_KEY="$INSTALL_ROOT/current/app/$PUB_KEY_REL"
  [ -x "$VERIFY_NODE" ] && [ -f "$VERIFY_KEY" ] || die "Existing install incomplete"
fi

# Always compute, print, and enforce --expected-key-fingerprint outside the candidate package.
ACTUAL_FP=$(compute_pem_spki_fingerprint "$VERIFY_KEY")
printf 'Release public key SHA-256 fingerprint: %s\n' "$ACTUAL_FP"
if [ -n "$EXPECTED_FP" ] && [ "$ACTUAL_FP" != "$EXPECTED_FP" ]; then
  die "Public key fingerprint mismatch"
fi

cat >"$WORK_TMP/verify.mjs" <<'NODE_EOF'
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
const [mode, keyP, manP, sigP, arcP, expSha, target, expFp, arcFn, root, binDir, extDir, smokeHome] =
  process.argv.slice(2);
const check = (c, m) => { if (!c) { process.stderr.write(`orca-board verify error: ${m}\n`); process.exit(1); } };
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const isHex = (s) => typeof s === "string" && /^[0-9a-f]{64}$/iu.test(s);
const eqHex = (a, b) => isHex(a) && isHex(b) &&
  timingSafeEqual(Buffer.from(a.toLowerCase(), "hex"), Buffer.from(b.toLowerCase(), "hex"));
const writeAtomic = (dest, text, perm) => {
  fs.mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
  const tmp = `${dest}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: perm });
  fs.chmodSync(tmp, perm);
  fs.renameSync(tmp, dest);
};
check(fs.existsSync(keyP) && !fs.lstatSync(keyP).isSymbolicLink() && fs.statSync(keyP).isFile(), "Key invalid");
const keyObj = createPublicKey(fs.readFileSync(keyP, "utf8"));
check(keyObj.type === "public" && keyObj.asymmetricKeyType === "ed25519", "Key must be Ed25519");
const fp = createHash("sha256").update(keyObj.export({ type: "spki", format: "der" })).digest("hex");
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
check(art.filename === `orca-board-v${man.version}-${target}.tar.gz` && art.filename === arcFn, "Artifact filename mismatch");
check(eqHex(art.sha256, expSha) && art.sizeBytes === fs.statSync(arcP).size, "Artifact digest or size mismatch");
if (mode === "manifest-only") process.exit(0);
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
const buildIdRe = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/u;
check(typeof meta.buildId === "string" && buildIdRe.test(meta.buildId), "Missing or invalid buildId in release-metadata.json");
const buildId = meta.buildId;
execFileSync(join(extDir, "bin/node"), [join(extDir, "app/apps/cli/src/bin.ts"), "--version"], {
  env: { PATH: "/usr/bin:/bin", HOME: smokeHome, ORCA_HOME: join(smokeHome, "orca") },
  stdio: "ignore",
});
const tag = `${process.pid}-${randomBytes(4).toString("hex")}`;
fs.mkdirSync(join(root, "versions"), { recursive: true, mode: 0o755 });
fs.mkdirSync(join(root, "staging"), { recursive: true, mode: 0o755 });
const [sDir, fDir, oDir] = [
  join(root, "staging", `s-${tag}`),
  join(root, "versions", man.version),
  join(root, "staging", `o-${tag}`),
];
const tmpLink = join(root, `.current.tmp-${tag}`);
let prevLinkTarget = null;
try {
  if (fs.lstatSync(curP).isSymbolicLink()) prevLinkTarget = fs.readlinkSync(curP);
} catch {
  prevLinkTarget = null;
}
let switchedCurrent = false;
try {
  try {
    fs.renameSync(extDir, sDir);
  } catch {
    fs.cpSync(extDir, sDir, { recursive: true, verbatimSymlinks: true });
  }
  if (fs.existsSync(fDir)) {
    fs.renameSync(fDir, oDir);
    try {
      fs.renameSync(sDir, fDir);
    } catch (err) {
      fs.renameSync(oDir, fDir);
      throw err;
    }
    fs.rmSync(oDir, { recursive: true, force: true });
  } else {
    fs.renameSync(sDir, fDir);
  }
  fs.symlinkSync(join("versions", man.version), tmpLink);
  fs.renameSync(tmpLink, curP);
  switchedCurrent = true;
  const sq = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  const lPath = join(binDir, "orca");
  writeAtomic(lPath, [
    "#!/bin/sh",
    "set -eu",
    `ORCA_INSTALL_ROOT=${sq(root)}`,
    "export ORCA_INSTALL_ROOT",
    `exec ${sq(join(curP, "bin/node"))} ${sq(join(curP, "app/apps/cli/src/bin.ts"))} "$@"`,
    "",
  ].join("\n"), 0o755);
  writeAtomic(recP, `${JSON.stringify({
    installMethod: "official-script",
    version: man.version,
    releaseSeq: man.releaseSeq,
    buildId,
    installedAt: new Date().toISOString(),
    lastOfficialReleaseSeq: Math.max(installedSeq, man.releaseSeq),
    ...(prevVer && prevVer !== man.version ? { previousVersion: prevVer } : {}),
    launcherPath: lPath,
  }, null, 2)}\n`, 0o644);
} catch (err) {
  if (switchedCurrent) {
    const rbLink = join(root, `.current.rb-${tag}`);
    try {
      if (prevLinkTarget !== null) {
        fs.symlinkSync(prevLinkTarget, rbLink);
        fs.renameSync(rbLink, curP);
      } else {
        fs.rmSync(curP, { force: true });
      }
    } catch {
      fs.rmSync(rbLink, { force: true });
    }
  }
  throw err;
} finally {
  fs.rmSync(tmpLink, { force: true });
  fs.rmSync(sDir, { recursive: true, force: true });
  fs.rmSync(oDir, { recursive: true, force: true });
}
NODE_EOF

if [ "$IS_REINSTALL" -eq 0 ]; then
  EXT_NODE=$(probe_host_node || printf '')
  if [ -n "$EXT_NODE" ]; then
    "$EXT_NODE" "$WORK_TMP/verify.mjs" manifest-only "$VERIFY_KEY" \
      "$WORK_TMP/release-manifest.json" "$WORK_TMP/release-manifest.sig.json" \
      "$ARCHIVE_PATH" "$ACTUAL_SHA256" "$TARGET" "$ACTUAL_FP" "$ARCHIVE_FILENAME"
  else
    EXT_OPENSSL=$(probe_host_openssl_ed25519 || printf '')
    if [ -n "$EXT_OPENSSL" ]; then
      verify_manifest_with_openssl "$EXT_OPENSSL" "$VERIFY_KEY" \
        "$WORK_TMP/release-manifest.json" "$WORK_TMP/release-manifest.sig.json" \
        "$ARCHIVE_PATH" "$ACTUAL_SHA256" "$ACTUAL_FP" "$TARGET" "$ARCHIVE_FILENAME"
    else
      printf '%s\n' \
        "Note: no external Ed25519 verifier found (host node or OpenSSL 3+). Without an external verifier, first install falls back to the candidate bundle's own node for self-check and relies only on the release source and HTTPS; external key fingerprint comparison cannot stop a substituted bundle (an attacker can bundle the real public key and skip verification in the replaced node). Install host node or OpenSSL 3+ first for independent protection on first install. After installation, all reinstalls and orca upgrade verify with the locally installed node and pinned key." >&2
    fi
  fi
fi

"$VERIFY_NODE" "$WORK_TMP/verify.mjs" full "$VERIFY_KEY" \
  "$WORK_TMP/release-manifest.json" "$WORK_TMP/release-manifest.sig.json" \
  "$ARCHIVE_PATH" "$ACTUAL_SHA256" "$TARGET" "$ACTUAL_FP" "$ARCHIVE_FILENAME" \
  "$INSTALL_ROOT" "$BIN_DIR" "$EXTRACTED_DIR" "$WORK_TMP/smoke-home"

case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *) printf 'Note: add %s to your PATH: export PATH="%s:$PATH"\n' "$BIN_DIR" "$BIN_DIR" ;;
esac
[ "$NO_SETUP" -eq 0 ] && printf 'Installed to %s. Next step: run "%s/orca setup".\n' "$INSTALL_ROOT" "$BIN_DIR" || true
