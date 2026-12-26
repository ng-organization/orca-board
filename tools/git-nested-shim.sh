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

has_stateless_rpc() {
  local skip="$1"
  shift
  local idx=0
  local first=1
  local arg
  for arg in "$@"; do
    if [ "$idx" -le "$skip" ]; then
      idx=$((idx + 1))
      continue
    fi
    if [ "$first" -eq 1 ]; then
      if [ "$arg" != "--stateless-rpc" ]; then
        return 1
      fi
      first=0
    else
      case "$arg" in
        --no-st*)
          return 1
          ;;
      esac
    fi
    idx=$((idx + 1))
  done
  [ "$first" -eq 0 ]
}

exec_real_git() {
  local mode="$1"
  local g_count="$2"
  shift 2
  if [ "$mode" = "http-push" ]; then
    GIT_EXEC_PATH="$nested_dir" exec "${real_exec_path}/git-http-push" "$@"
  fi
  local g_args=()
  local k=0
  while [ "$k" -lt "$g_count" ]; do
    g_args+=("$1")
    shift
    k=$((k + 1))
  done
  if [ "$mode" = "capture" ]; then
    (
      unset GIT_CONFIG
      exec_real_git exec "${#g_args[@]}" ${g_args[@]+"${g_args[@]}"} "$@"
    )
    return $?
  fi
  GIT_EXEC_PATH="$nested_dir" exec "$real_git" ${g_args[@]+"${g_args[@]}"} -c help.autocorrect=0 "$@"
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

check_alias_chain() {
  local cur="$1"
  shift
  local seen=" "
  local depth=0
  local max_depth=64
  while [ "$depth" -lt "$max_depth" ]; do
    case "$seen" in
      *" ${cur} "*) return 0 ;;
    esac
    seen="${seen}${cur} "
    local alias_val=""
    if ! alias_val="$(exec_real_git capture "$#" "$@" config --get "alias.${cur}" 2>/dev/null)" || [ -z "$alias_val" ]; then
      if ! alias_val="$(exec_real_git capture "$#" "$@" config --get "alias.${cur}.command" 2>/dev/null)" || [ -z "$alias_val" ]; then
        return 0
      fi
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
      exec_real_git exec 0 send-pack "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git-send-pack" >&2
    exit 1
    ;;
  git-http-push)
    if has_stateless_rpc -1 "$@"; then
      if [ "${_ORCA_HTTP_PUSH_PASS:-}" = "1" ]; then
        unset _ORCA_HTTP_PUSH_PASS
        exec_real_git http-push 0 "$@"
      fi
      _ORCA_HTTP_PUSH_PASS=1 exec_real_git exec 0 http-push "$@"
    fi
    echo "已拦下不带 --stateless-rpc 的 git-http-push" >&2
    exit 1
    ;;
esac

global_args=()
repo_args=()
rest_args=()
subcmd=""
raw_args=("$@")
argc="$#"
i=0

while [ "$i" -lt "$argc" ]; do
  arg="${raw_args[$i]}"
  case "$arg" in
    -C|-c|--config-env|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)
      i=$((i + 1))
      if [ "$i" -ge "$argc" ]; then
        echo "已拦下缺少参数值的 git 全局参数：${arg}" >&2
        exit 1
      fi
      val="${raw_args[$i]}"
      global_args+=("$arg" "$val")
      repo_args+=("$arg" "$val")
      ;;
    --shallow-file)
      i=$((i + 1))
      if [ "$i" -ge "$argc" ]; then
        echo "已拦下缺少参数值的 git 全局参数：${arg}" >&2
        exit 1
      fi
      val="${raw_args[$i]}"
      global_args+=("$arg" "$val")
      ;;
    --exec-path=*)
      ;;
    --config-env=*|--git-dir=*|--work-tree=*|--namespace=*|--super-prefix=*|--attr-source=*)
      global_args+=("$arg")
      repo_args+=("$arg")
      ;;
    --list-cmds=*|--shallow-file=*)
      global_args+=("$arg")
      ;;
    --bare)
      global_args+=("$arg")
      repo_args+=("$arg")
      ;;
    -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--literal-pathspecs|--no-literal-pathspecs|--glob-pathspecs|--no-glob-pathspecs|--noglob-pathspecs|--no-noglob-pathspecs|--icase-pathspecs|--no-icase-pathspecs|--no-optional-locks|--no-advice)
      global_args+=("$arg")
      ;;
    -h|--help|-v|--version|--html-path|--man-path|--info-path|--exec-path)
      rest_args=("${raw_args[@]:$i}")
      exec_real_git exec "${#global_args[@]}" ${global_args[@]+"${global_args[@]}"} ${rest_args[@]+"${rest_args[@]}"}
      ;;
    --)
      echo "已拦下不认得的 git 全局参数：--" >&2
      exit 1
      ;;
    -*)
      echo "已拦下不认得的 git 全局参数：${arg}" >&2
      exit 1
      ;;
    *)
      subcmd="$arg"
      rest_args=("${raw_args[@]:$i}")
      break
      ;;
  esac
  i=$((i + 1))
done

if [ -z "$subcmd" ]; then
  exec_real_git exec "${#global_args[@]}" ${global_args[@]+"${global_args[@]}"}
fi

case "$subcmd" in
  push)
    exec "$shim" "$@"
    ;;
  send-pack)
    if has_stateless_rpc 0 ${rest_args[@]+"${rest_args[@]}"}; then
      exec_real_git exec "${#global_args[@]}" ${global_args[@]+"${global_args[@]}"} ${rest_args[@]+"${rest_args[@]}"}
    fi
    echo "已拦下不带 --stateless-rpc 的 git ${subcmd}" >&2
    exit 1
    ;;
  http-push)
    if has_stateless_rpc 0 ${rest_args[@]+"${rest_args[@]}"}; then
      _ORCA_HTTP_PUSH_PASS=1 exec_real_git exec "${#global_args[@]}" ${global_args[@]+"${global_args[@]}"} ${rest_args[@]+"${rest_args[@]}"}
    fi
    echo "已拦下不带 --stateless-rpc 的 git ${subcmd}" >&2
    exit 1
    ;;
esac

check_blocked_prefix_cmd "$subcmd"

if is_in_list "$subcmd" "$_builtins" || is_in_list "git-${subcmd}" "$_exec_names"; then
  exec_real_git exec "${#global_args[@]}" ${global_args[@]+"${global_args[@]}"} ${rest_args[@]+"${rest_args[@]}"}
fi

check_alias_chain "$subcmd" ${repo_args[@]+"${repo_args[@]}"}

exec_real_git exec "${#global_args[@]}" ${global_args[@]+"${global_args[@]}"} ${rest_args[@]+"${rest_args[@]}"}
