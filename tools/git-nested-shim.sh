#!/bin/bash
set -euo pipefail

real_git=@REAL_GIT@
real_exec_path=@REAL_EXEC_PATH@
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

has_stateless_rpc() {
  local skip="$1"
  shift
  local idx=0
  local arg
  for arg in "$@"; do
    if [ "$idx" -le "$skip" ]; then
      idx=$((idx + 1))
      continue
    fi
    if [ "$arg" = "--" ]; then
      break
    fi
    if [ "$arg" = "--stateless-rpc" ]; then
      return 0
    fi
  done
  return 1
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
      -C|-c|--config-env|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)
        skip_next=1
        ;;
      --config-env=*|--exec-path=*|--git-dir=*|--work-tree=*|--namespace=*|--super-prefix=*|--attr-source=*|--list-cmds=*)
        ;;
      -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--bare|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-advice)
        ;;
      -*)
        ;;
      *)
        printf '%s' "$word"
        return 0
        ;;
    esac
  done
  return 1
}

check_alias_chain() {
  local cur="$1"
  shift
  local seen=" "
  local depth=0
  while [ "$depth" -lt 16 ]; do
    case "$seen" in
      *" ${cur} "*) return 0 ;;
    esac
    seen="${seen}${cur} "
    local alias_val=""
    if ! alias_val="$("$real_git" "$@" config --get "alias.${cur}" 2>/dev/null)"; then
      return 0
    fi
    if [ -z "$alias_val" ]; then
      return 0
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
}

invoked_name="${0##*/}"
case "$invoked_name" in
  git-push)
    exec "$shim" push "$@"
    ;;
  git-send-pack)
    if has_stateless_rpc -1 "$@"; then
      exec "$real_git" send-pack "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git-send-pack" >&2
    exit 1
    ;;
  git-http-push)
    if has_stateless_rpc -1 "$@"; then
      exec "$real_git" http-push "$@"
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
    --config-env=*|--git-dir=*|--work-tree=*|--namespace=*|--super-prefix=*|--attr-source=*)
      repo_flags+=("$arg")
      ;;
    --exec-path=*|--list-cmds=*)
      ;;
    --bare)
      repo_flags+=("$arg")
      ;;
    -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-advice)
      ;;
    -v|--version|-h|--help|--html-path|--man-path|--info-path|--exec-path)
      exec "$real_git" "$@"
      ;;
    --)
      exec "$real_git" "$@"
      ;;
    -*)
      exec "$real_git" "$@"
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
  exec "$real_git" "$@"
fi

case "$subcmd" in
  push)
    exec "$shim" "$@"
    ;;
  send-pack|http-push)
    if has_stateless_rpc "$subcmd_idx" "$@"; then
      exec "$real_git" "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git ${subcmd}" >&2
    exit 1
    ;;
esac

check_blocked_prefix_cmd "$subcmd"

if is_in_list "$subcmd" "$_builtins"; then
  exec "$real_git" "$@"
fi

check_alias_chain "$subcmd" ${repo_flags[@]+"${repo_flags[@]}"}

exec "$real_git" "$@"
