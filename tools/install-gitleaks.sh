#!/usr/bin/env bash
# 装固定版本的 gitleaks，校验 sha256，不对就不装。本机和 CI 用的是同一份。
# 用法：tools/install-gitleaks.sh [安装目录]，默认 ~/.local/bin
# 升级：改 VERSION 和下面三行 sha256（取自该版本发布页的 checksums.txt）。
set -euo pipefail

VERSION=8.30.1
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  arch=linux_x64;    sum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux-aarch64) arch=linux_arm64;  sum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  Darwin-arm64)  arch=darwin_arm64; sum=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  *) echo "不支持的平台：$(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

dest=${1:-$HOME/.local/bin}
if [ -x "$dest/gitleaks" ] && "$dest/gitleaks" version 2>/dev/null | grep -qx "v\?$VERSION"; then
  echo "gitleaks $VERSION 已经在 $dest"; exit 0
fi

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=ci-guards/checksum/verify-sha256.sh
source "$script_dir/ci-guards/checksum/verify-sha256.sh"
# shellcheck source=ci-guards/checksum/download-with-retry.sh
source "$script_dir/ci-guards/checksum/download-with-retry.sh"

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
file=gitleaks_${VERSION}_${arch}.tar.gz
download_with_retry "https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${file}" "$tmp/$file" "$file"
verify_sha256 "$sum" "$tmp/$file"
tar -xzf "$tmp/$file" -C "$tmp" gitleaks
mkdir -p "$dest"
install -m 0755 "$tmp/gitleaks" "$dest/gitleaks"
echo "装好了：$dest/gitleaks $("$dest/gitleaks" version)"
