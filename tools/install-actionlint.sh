#!/usr/bin/env bash
# 装固定版本的 actionlint，校验 sha256，不对就不装。本机和 CI 用的是同一份。
# 用法：tools/install-actionlint.sh [安装目录]，默认安装到仓内缓存 node_modules/.cache/orca-board/bin
# 升级：改 VERSION 和下面四行 sha256（取自该版本发布页的 actionlint_<VERSION>_checksums.txt）。
set -euo pipefail

VERSION=1.7.12
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  arch=linux_amd64;  sum=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8 ;;
  Linux-aarch64) arch=linux_arm64;  sum=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6 ;;
  Darwin-x86_64) arch=darwin_amd64; sum=5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644 ;;
  Darwin-arm64)  arch=darwin_arm64; sum=aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f ;;
  *) echo "不支持的平台：$(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

repo_root=$(cd "$(dirname "$0")/.." && pwd)
dest=${1:-"$repo_root/node_modules/.cache/orca-board/bin"}
if [ -x "$dest/actionlint" ] && "$dest/actionlint" -version 2>/dev/null | head -n 1 | grep -qx "$VERSION"; then
  echo "actionlint $VERSION 已经在 $dest"
  exit 0
fi

# shellcheck source=ci-guards/checksum/verify-sha256.sh
source "$repo_root/tools/ci-guards/checksum/verify-sha256.sh"
# shellcheck source=ci-guards/checksum/download-with-retry.sh
source "$repo_root/tools/ci-guards/checksum/download-with-retry.sh"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
file="actionlint_${VERSION}_${arch}.tar.gz"
download_with_retry "https://github.com/rhysd/actionlint/releases/download/v${VERSION}/${file}" "$tmp/$file" "$file"
verify_sha256 "$sum" "$tmp/$file"
tar -xzf "$tmp/$file" -C "$tmp" actionlint
mkdir -p "$dest"
install -m 0755 "$tmp/actionlint" "$dest/actionlint"
echo "装好了：$dest/actionlint $("$dest/actionlint" -version | head -n 1)"
