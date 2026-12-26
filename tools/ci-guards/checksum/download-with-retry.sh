download_with_retry() {
  local url=${1:-}
  local output=${2:-}
  local label=${3:-$url}
  local max_elapsed=${4:-120}

  if [ -z "$url" ] || [ -z "$output" ]; then
    echo "下载失败（${label}）：缺少下载地址或输出路径" >&2
    return 1
  fi

  local max_attempts=4
  local delay=1
  local attempt=1
  local start_seconds=$SECONDS
  local err_file
  err_file=$(mktemp "${output}.err.XXXXXX")

  local http_code=""
  local curl_exit=0
  local file_exists=0
  local err_text=""
  local retryable=0
  local last_error=""
  local last_exit=1
  local elapsed=0
  local remaining=0
  local sleep_secs=0

  while true; do
    rm -f "$output"
    : >"$err_file"
    http_code=""
    curl_exit=0
    file_exists=0
    http_code=$(curl -fsSL --connect-timeout 10 --speed-limit 1024 --speed-time 20 --max-time 300 -o "$output" -w '%{http_code}' "$url" 2>"$err_file") || curl_exit=$?
    http_code=$(LC_ALL=C tr -d '[:space:]' <<< "$http_code")

    if [ -f "$output" ]; then
      file_exists=1
    fi

    if [ "$curl_exit" -eq 0 ] && [ "$file_exists" -eq 1 ]; then
      case "$http_code" in
        ""|2[0-9][0-9])
          rm -f "$err_file"
          return 0
          ;;
      esac
    fi

    rm -f "$output"
    err_text=""
    if [ -s "$err_file" ]; then
      err_text=$( (LC_ALL=C tr '\r\n' '  ' < "$err_file"; printf '\n') | LC_ALL=C sed 's/[[:space:]][[:space:]]*/ /g; s/^ //; s/ $//' ) || err_text=""
    fi

    retryable=0
    case "$curl_exit" in
      6|7|16|18|28|35|52|55|56|92)
        retryable=1
        last_error="curl 退出码 ${curl_exit}"
        ;;
      0|22)
        case "$http_code" in
          403|408|429|5[0-9][0-9])
            retryable=1
            last_error="HTTP ${http_code}"
            ;;
          ""|000|2[0-9][0-9])
            if [ "$curl_exit" -eq 0 ] && [ "$file_exists" -eq 0 ]; then
              last_error="未生成输出文件"
            else
              last_error="curl 退出码 ${curl_exit}"
            fi
            ;;
          *)
            last_error="HTTP ${http_code}"
            ;;
        esac
        ;;
      *)
        last_error="curl 退出码 ${curl_exit}"
        ;;
    esac
    if [ -n "$err_text" ]; then
      last_error="${last_error}（${err_text}）"
    fi

    if [ "$curl_exit" -ne 0 ]; then
      last_exit=$curl_exit
    else
      last_exit=1
    fi

    if [ "$retryable" -ne 1 ] || [ "$attempt" -ge "$max_attempts" ]; then
      break
    fi

    elapsed=$((SECONDS - start_seconds))
    remaining=$((max_elapsed - elapsed))
    if [ "$remaining" -le 0 ]; then
      break
    fi

    sleep_secs=$delay
    if [ "$sleep_secs" -gt "$remaining" ]; then
      sleep_secs=$remaining
    fi

    echo "下载失败（${label}），第 ${attempt} 次尝试出错（${last_error}），${sleep_secs} 秒后重试" >&2
    sleep "$sleep_secs"
    delay=$((delay * 2))
    attempt=$((attempt + 1))
  done

  rm -f "$err_file" "$output"
  echo "下载失败（${label}）：试了 ${attempt} 次仍未成功，最后一次错误：${last_error}" >&2
  return "$last_exit"
}
