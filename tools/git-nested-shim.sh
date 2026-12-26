#!/bin/bash
set -euo pipefail

real_git=@REAL_GIT@
real_exec_path=@REAL_EXEC_PATH@
nested_dir=@NESTED_DIR@
shim=@SHIM@

_builtins='
@BUILTINS@
'

_exec_names='
@EXEC_NAMES@
'

is_in_list() {
  local needle="$1"
  local list="$2"
  case "$needle" in
    *'*'*|*'?'*|*'['*|*$'\n'*) return 1 ;;
  esac
  case "$list" in
    *$'\n'"$needle"$'\n'*) return 0 ;;
    *) return 1 ;;
  esac
}

is_no_stateless_rpc() {
  case "$1" in
    --no-st|--no-sta|--no-stat|--no-state|--no-statel|--no-statele|--no-stateles|--no-stateless|--no-stateless-|--no-stateless-r|--no-stateless-rp|--no-stateless-rpc)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

has_stateless_rpc() {
  local skip="$1"
  shift
  local idx=0
  local found=0
  local skip_opt_val=0
  local arg
  for arg in "$@"; do
    if [ "$idx" -le "$skip" ]; then
      idx=$((idx + 1))
      continue
    fi
    if [ "$skip_opt_val" -eq 1 ]; then
      skip_opt_val=0
      idx=$((idx + 1))
      continue
    fi
    if [ "$arg" = "--" ]; then
      break
    fi
    case "$arg" in
      -o|--push-option|--receive-pack|--exec)
        skip_opt_val=1
        ;;
      --stateless-rpc)
        found=1
        ;;
      *)
        if is_no_stateless_rpc "$arg"; then
          found=0
        fi
        ;;
    esac
    idx=$((idx + 1))
  done
  [ "$found" -eq 1 ]
}

exec_real_git() {
  GIT_EXEC_PATH="$nested_dir" exec "$real_git" "$@"
}

exec_real_git_clean() {
  if [ "$seen_exec_path_eq" -eq 1 ]; then
    local out=()
    local i=0
    local a
    for a in "$@"; do
      if [ "$i" -lt "$subcmd_idx" ]; then
        case "$a" in
          --exec-path=*)
            i=$((i + 1))
            continue
            ;;
        esac
      fi
      out+=("$a")
      i=$((i + 1))
    done
    GIT_EXEC_PATH="$nested_dir" exec "$real_git" ${out[@]+"${out[@]}"}
  fi
  GIT_EXEC_PATH="$nested_dir" exec "$real_git" "$@"
}

check_blocked_prefix_cmd() {
  local cmd="$1"
  if [ "$cmd" = "remote-ext" ]; then
    echo "已拦下 git 子命令：${cmd}" >&2
    exit 1
  fi
  case "$cmd" in
    remote-*|merge-*)
      if ! is_in_list "$cmd" "$_builtins" && ! is_in_list "git-${cmd}" "$_exec_names"; then
        echo "已拦下 git 子命令：${cmd}" >&2
        exit 1
      fi
      ;;
  esac
}

strip_quotes() {
  local s="$1"
  local prev=""
  while [ "$s" != "$prev" ]; do
    prev="$s"
    case "$s" in
      \"*\") s="${s#\"}"; s="${s%\"}" ;;
      \'*\') s="${s#\'}"; s="${s%\'}" ;;
      \\*) s="${s#\\}" ;;
    esac
  done
  printf '%s' "$s"
}

extract_first_cmd_from_alias() {
  local raw="$1"
  local skip_next=0
  local word
  for word in $raw; do
    if [ "$skip_next" -eq 1 ]; then
      skip_next=0
      continue
    fi
    case "$word" in
      -C|-c|--config-env|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source|--shallow-file)
        skip_next=1
        ;;
      --config-env=*|--exec-path=*|--git-dir=*|--work-tree=*|--namespace=*|--super-prefix=*|--attr-source=*|--list-cmds=*|--shallow-file=*)
        ;;
      -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--bare|--literal-pathspecs|--no-literal-pathspecs|--glob-pathspecs|--no-glob-pathspecs|--noglob-pathspecs|--no-noglob-pathspecs|--icase-pathspecs|--no-icase-pathspecs|--no-optional-locks|--no-advice)
        ;;
      -*)
        ;;
      *)
        strip_quotes "$word"
        return 0
        ;;
    esac
  done
  return 1
}

is_known_alias=0

check_alias_chain() {
  local cur="$1"
  shift
  local seen=" "
  local depth=0
  local max_depth=64
  is_known_alias=0
  while [ "$depth" -lt "$max_depth" ]; do
    case "$seen" in
      *" ${cur} "*) return 0 ;;
    esac
    seen="${seen}${cur} "
    local alias_val=""
    if ! alias_val="$(GIT_EXEC_PATH="$nested_dir" "$real_git" "$@" config --get "alias.${cur}" 2>/dev/null)" || [ -z "$alias_val" ]; then
      if ! alias_val="$(GIT_EXEC_PATH="$nested_dir" "$real_git" "$@" config --get "alias.${cur}.command" 2>/dev/null)" || [ -z "$alias_val" ]; then
        return 0
      fi
    fi
    if [ "$depth" -eq 0 ]; then
      is_known_alias=1
    fi
    case "$alias_val" in
      '!'*) return 0 ;;
    esac
    local target=""
    if ! target="$(extract_first_cmd_from_alias "$alias_val")"; then
      return 0
    fi
    case "$target" in
      push|send-pack|http-push)
        echo "已拦下指向 ${target} 的 git 别名：${cur}" >&2
        exit 1
        ;;
    esac
    check_blocked_prefix_cmd "$target"
    if is_in_list "$target" "$_builtins"; then
      return 0
    fi
    cur="$target"
    depth=$((depth + 1))
  done
  echo "已拦下嵌套过深的 git 别名：${cur}" >&2
  exit 1
}

invoked_name="${0##*/}"
case "$invoked_name" in
  git-push)
    exec "$shim" push "$@"
    ;;
  git-send-pack)
    if has_stateless_rpc -1 "$@"; then
      exec_real_git send-pack "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git-send-pack" >&2
    exit 1
    ;;
  git-http-push)
    if has_stateless_rpc -1 "$@"; then
      if [ "${_ORCA_HTTP_PUSH_PASS:-}" = "1" ]; then
        unset _ORCA_HTTP_PUSH_PASS
        exec "${real_exec_path}/git-http-push" "$@"
      fi
      _ORCA_HTTP_PUSH_PASS=1 exec_real_git http-push "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git-http-push" >&2
    exit 1
    ;;
esac

subcmd=""
subcmd_idx=-1
skip_next=0
repo_flags=()
expect_repo_val=0
seen_exec_path_eq=0
idx=0

for arg in "$@"; do
  if [ "$skip_next" -eq 1 ]; then
    if [ "$expect_repo_val" -eq 1 ]; then
      repo_flags+=("$arg")
      expect_repo_val=0
    fi
    skip_next=0
    idx=$((idx + 1))
    continue
  fi
  case "$arg" in
    -C|-c|--config-env|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)
      repo_flags+=("$arg")
      expect_repo_val=1
      skip_next=1
      ;;
    --shallow-file)
      skip_next=1
      ;;
    --config-env=*|--git-dir=*|--work-tree=*|--namespace=*|--super-prefix=*|--attr-source=*)
      repo_flags+=("$arg")
      ;;
    --exec-path=*)
      seen_exec_path_eq=1
      ;;
    --list-cmds=*|--shallow-file=*)
      ;;
    --bare)
      repo_flags+=("$arg")
      ;;
    -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--literal-pathspecs|--no-literal-pathspecs|--glob-pathspecs|--no-glob-pathspecs|--noglob-pathspecs|--no-noglob-pathspecs|--icase-pathspecs|--no-icase-pathspecs|--no-optional-locks|--no-advice)
      ;;
    -v|--version|-h|--help|--html-path|--man-path|--info-path|--exec-path)
      exec "$real_git" "$@"
      ;;
    --)
      subcmd_idx="$idx"
      exec_real_git_clean "$@"
      ;;
    -*)
      ;;
    *)
      subcmd="$arg"
      subcmd_idx="$idx"
      break
      ;;
  esac
  idx=$((idx + 1))
done

if [ -z "$subcmd" ]; then
  subcmd_idx=$#
  exec_real_git_clean "$@"
fi

case "$subcmd" in
  push)
    exec "$shim" "$@"
    ;;
  send-pack)
    if has_stateless_rpc "$subcmd_idx" "$@"; then
      exec_real_git_clean "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git ${subcmd}" >&2
    exit 1
    ;;
  http-push)
    if has_stateless_rpc "$subcmd_idx" "$@"; then
      _ORCA_HTTP_PUSH_PASS=1 exec_real_git_clean "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git ${subcmd}" >&2
    exit 1
    ;;
esac

check_blocked_prefix_cmd "$subcmd"

if is_in_list "$subcmd" "$_builtins"; then
  exec_real_git_clean "$@"
fi

check_alias_chain "$subcmd" ${repo_flags[@]+"${repo_flags[@]}"}

if [ "$is_known_alias" -eq 0 ] && ! is_in_list "git-${subcmd}" "$_exec_names" && ! command -v "git-${subcmd}" >/dev/null 2>&1; then
  echo "已拦下不认得的 git 子命令：${subcmd}" >&2
  exit 1
fi

exec_real_git_clean "$@"
