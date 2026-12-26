#!/bin/bash
# git 防泄露替身入口：废除整条子命令快速放行，仅无子命令退出项与逐参数白名单校验的 rev-parse 免启 Node（且执行前按唯一白名单清洗环境变量）；其余全部子命令、全局改写项、别名与 push 一律交 check-git-push 校验。
# 本脚本不依赖 PATH 查找 bash/env/dirname/readlink/git/node，必需绝对路径由安装脚本写入启动文件。
set -euo pipefail

reinstall_hint="请运行 node tools/install-shims.ts 重新安装防泄露替身（见 docs/push-guard.md）。"

depth="${ORCA_BOARD_GIT_DEPTH:-0}"
if [[ ! "$depth" =~ ^[0-9]+$ ]]; then
  echo "git 防泄露替身检测到非法的递归深度（ORCA_BOARD_GIT_DEPTH），已中止。${reinstall_hint}" >&2
  exit 1
fi
if [ "$depth" -ge 4 ]; then
  echo "git 防泄露替身检测到递归调用，已中止。${reinstall_hint}" >&2
  exit 1
fi

real_git="${ORCA_BOARD_REAL_GIT:-}"
if [ -z "$real_git" ] || [[ "$real_git" != /* ]]; then
  echo "git 防泄露替身缺少有效的真 git 绝对路径（ORCA_BOARD_REAL_GIT 未设置或非绝对路径，不从 PATH 推导）。${reinstall_hint}" >&2
  exit 127
fi
if [ ! -x "$real_git" ] || [ -d "$real_git" ] || [ "$real_git" -ef "$0" ] || { [ -n "${ORCA_BOARD_GIT_SHIM:-}" ] && [ "$real_git" -ef "$ORCA_BOARD_GIT_SHIM" ]; }; then
  echo "git 防泄露替身配置的 ORCA_BOARD_REAL_GIT 无效、不可执行或指向替身自身（${real_git}）。${reinstall_hint}" >&2
  exit 127
fi

subcmd=""
skip_next=0
fast_exit=0
needs_guard=0
in_rev_parse=0
for arg in "$@"; do
  if [ "$in_rev_parse" -eq 1 ]; then
    case "$arg" in
      --abbrev-ref|--absolute-git-dir|--git-common-dir|--git-dir|--is-bare-repository|--is-inside-git-dir|--is-inside-work-tree|--is-shallow-repository|--quiet|--short|--show-cdup|--show-prefix|--show-toplevel|--symbolic-full-name|--verify|-q)
        ;;
      -*)
        needs_guard=1
        break
        ;;
      *)
        ;;
    esac
    continue
  fi
  if [ "$skip_next" -eq 1 ]; then
    skip_next=0
    continue
  fi
  case "$arg" in
    -C|--namespace|--super-prefix|--attr-source)
      skip_next=1
      ;;
    -v|--version|-h|--help|--html-path|--man-path|--info-path)
      fast_exit=1
      break
      ;;
    -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-advice|--namespace=*|--super-prefix=*|--attr-source=*|--list-cmds=*)
      ;;
    -*)
      needs_guard=1
      break
      ;;
    rev-parse)
      subcmd="$arg"
      in_rev_parse=1
      ;;
    *)
      subcmd="$arg"
      needs_guard=1
      break
      ;;
  esac
done

fast_passthrough=0
if [ "$needs_guard" -eq 0 ] && [ "$skip_next" -eq 0 ]; then
  if [ "$fast_exit" -eq 1 ] || [ -z "$subcmd" ] || [ "$in_rev_parse" -eq 1 ]; then
    fast_passthrough=1
  fi
fi

if [ "$fast_passthrough" -eq 1 ]; then
  for _orca_v in $(compgen -e); do
    case "$_orca_v" in
      BASH_ENV|ENV|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_ASKPASS|GIT_ATTR_SOURCE|GIT_COMMON_DIR|GIT_CONFIG|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_*|GIT_CONFIG_PARAMETERS|GIT_CONFIG_SYSTEM|GIT_CONFIG_VALUE_*|GIT_DIR|GIT_EXTERNAL_DIFF|GIT_INDEX_FILE|GIT_NAMESPACE|GIT_OBJECT_DIRECTORY|GIT_PAGER|GIT_PROXY_COMMAND|GIT_RECEIVE_PACK|GIT_SSH|GIT_SSH_COMMAND|GIT_SUPER_PREFIX|GIT_TEMPLATE_DIR|GIT_UPLOAD_PACK|GIT_WORK_TREE|LD_PRELOAD|SSH_ASKPASS|DYLD_*)
        fast_passthrough=0
        break
        ;;
    esac
  done
fi

if [ "$fast_passthrough" -eq 1 ]; then
  for _orca_ed in EDITOR VISUAL GIT_EDITOR GIT_SEQUENCE_EDITOR; do
    _orca_ed_val="${!_orca_ed:-}"
    case "$_orca_ed_val" in
      ""|:|true|vi|vim|nvim|nano|emacs|emacsclient|code|subl|micro)
        ;;
      *)
        fast_passthrough=0
        break
        ;;
    esac
  done
fi

if [ "$fast_passthrough" -eq 1 ]; then
  for _orca_v in $(compgen -e); do
    case "$_orca_v" in
      AGY_SWAP_GEMINI_DIR|AGY_SWAP_HOME|CLAUDE_CONFIG_DIR|CLICOLOR|CLICOLOR_FORCE|COLORTERM|COLUMNS|CURL_CA_BUNDLE|GIT_AUTHOR_DATE|GIT_AUTHOR_EMAIL|GIT_AUTHOR_NAME|GIT_COMMITTER_DATE|GIT_COMMITTER_EMAIL|GIT_COMMITTER_NAME|GNUPGHOME|GPG_AGENT_INFO|GPG_TTY|HOME|HTTPS_PROXY|HTTP_PROXY|LANG|LANGUAGE|LC_ALL|LC_COLLATE|LC_CTYPE|LC_MESSAGES|LC_TIME|LINES|LOGNAME|NO_COLOR|NO_PROXY|ORCA_BOARD_PUSH_LOCAL_ONLY|ORCA_ROLE|ORCA_ROLE_BRANCH|PATH|SSH_AGENT_PID|SSH_AUTH_SOCK|SSH_CONNECTION|SSH_TTY|SSL_CERT_DIR|SSL_CERT_FILE|TEMP|TERM|TMP|TMPDIR|TZ|USER|XDG_CACHE_HOME|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_RUNTIME_DIR|http_proxy|https_proxy|no_proxy)
        ;;
      *)
        unset -v "$_orca_v" 2>/dev/null || true
        ;;
    esac
  done
  ORCA_BOARD_GIT_DEPTH="$((depth + 1))" exec "$real_git" "$@"
fi

node_bin="${ORCA_BOARD_NODE_BIN:-}"
if [ -z "$node_bin" ] || [[ "$node_bin" != /* ]]; then
  echo "已拦下 git push：缺少有效的 node 绝对路径（ORCA_BOARD_NODE_BIN 未设置或非绝对路径，不从 PATH 推导）。${reinstall_hint}" >&2
  exit 1
fi
if [ ! -x "$node_bin" ] || [ -d "$node_bin" ]; then
  echo "已拦下 git push：配置的 ORCA_BOARD_NODE_BIN 不可执行（${node_bin}）。${reinstall_hint}" >&2
  exit 1
fi

script_path="${BASH_SOURCE[0]}"
if [[ "$script_path" == */* ]]; then
  self_dir="${script_path%/*}"
  [ -z "$self_dir" ] && self_dir="/"
else
  self_dir="."
fi
self_dir="$(cd "$self_dir" && pwd -P)"

if [ -f "${self_dir}/check-git-push.mjs" ]; then
  check_script="${self_dir}/check-git-push.mjs"
elif [ -f "${self_dir}/check-git-push.ts" ]; then
  check_script="${self_dir}/check-git-push.ts"
else
  echo "已拦下 git push：未找到检查脚本（${self_dir}/check-git-push.mjs 或 .ts）。${reinstall_hint}" >&2
  exit 1
fi

ORCA_BOARD_GIT_SHIM="${ORCA_BOARD_GIT_SHIM:-$0}" exec "$node_bin" "$check_script" "$@"
