[English](README.md)

# orca-board

在自己的机器上指挥一群 AI 编程助手干活的工具。底层基于 `herdr-core`（`hc`），后台、命令工具与看板全部使用 TypeScript。

> 当前状态：第一版仍在开发中。

## 一键安装

在 Linux（`x86_64`、`aarch64`）或 macOS（`arm64`、`x86_64`）上无需 `sudo`，使用 `install.sh` 一条命令即可将带签名的正式版本包（内置官方 Node 26、编排默认配置表与防泄露替身快照）装入家目录：

```bash
curl -fsSL https://github.com/ng-organization/orca-board/releases/latest/download/install.sh | sh
```

首次全新安装时，`install.sh` 会在执行待装包内任何程序之前，由包外系统工具独立计算并打印 Ed25519 发版公钥的 SHA-256 指纹（传 `--expected-key-fingerprint` 时在包外直接硬比对）。当宿主机已有 `node` 或 OpenSSL 3+ 时，`install.sh` 还会于执行包内任何程序前在包外完成 `release-manifest.sig.json` Ed25519 验签，可拦截被替换的恶意包。若宿主机既没有 `node` 又没有 OpenSSL 3+（如裸机 macOS 仅带 LibreSSL），没有包外验签器，只能退回用待装包自带的 `node` 自查——此时首装只靠发行源本身加 HTTPS，包外指纹比对防不了换包（攻击者可原样带上真公钥骗过指纹比对、再用包自带的 `node` 跳过验签）；需要真正的首装独立防换包保护，请先安装宿主机 `node` 或 OpenSSL 3+。首次安装完成后，所有后续重装与 `orca upgrade` 均改用本地已装节点与钉死公钥验签，不再信任待装包自带程序：

```bash
curl -fsSL https://github.com/ng-organization/orca-board/releases/latest/download/install.sh | sh -s -- --expected-key-fingerprint <64位十六进制公钥指纹>
```

安装完成后运行 `orca setup` 配置本机依赖、防泄露替身与后台常驻服务。完整的配置、体检、升级、退回与卸载说明见 [中文使用指南](docs/guide/zh-CN/index.md)。

## 文档入口

- 对外使用指南：[中文使用指南](docs/guide/zh-CN/index.md) · [English Guide](docs/guide/en/index.md)
- 发版与密钥指南：[发版指南](docs/guide/zh-CN/release.md) · [Release Guide](docs/guide/en/release.md)
- 架构决定记录：[docs/adr/](docs/adr/)
- 项目词汇表：[GLOSSARY.md](GLOSSARY.md)

## 本地检查

```bash
pnpm install
bash tools/install-actionlint.sh
pnpm run check
```

本地检查还要求 `PATH` 中有 `gitleaks`（Linux 与 Apple Silicon macOS 可直接执行 `bash tools/install-gitleaks.sh` 安装与 CI 同一固定版本；Intel macOS 可通过 Homebrew 或官方发布包安装）。如果本机没有预装系统 Chrome/Chromium（或希望与 CI 使用同一固定版本的无头浏览器），先执行 `bash tools/testing/headless-browser/install-chromium-headless-shell.sh` 安装经 SHA-256 校验的 Playwright headless shell，或将 `ORCA_PLAYWRIGHT_EXECUTABLE_PATH` 指向本机的 Chromium/Chrome 可执行文件。

## 发版验签与公钥核对

每次正式发版的校验清单（`release-manifest.json`，包含只增不减的发版序号 `releaseSeq` 与四个平台压缩包的 SHA-256）都由仓库交办人在本机离线使用带密码保护的 Ed25519 私钥盖章签名（`release-manifest.sig.json`），同时附带 GitHub 构建来源证明（artifact attestation）。

固定的 Ed25519 公钥存放在仓库的 `apps/cli/src/release/release-signing.pub.pem`。在该公钥文件尚未生成并提交之前，发版工作流与程序内验签都会直接拒绝继续，不会跳过验签。

### 核对公钥指纹

可以用标准 OpenSSL 直接计算该 SPKI 公钥 DER 格式的 SHA-256 指纹（或在仓库根目录执行 `pnpm run release:fingerprint`）：

```bash
# Linux
openssl pkey -pubin -in apps/cli/src/release/release-signing.pub.pem -outform DER | sha256sum

# macOS
openssl pkey -pubin -in apps/cli/src/release/release-signing.pub.pem -outform DER | shasum -a 256
```

将得到的 64 位十六进制指纹与 `release-manifest.sig.json` 中的 `keyFingerprint` 以及官方 GitHub Releases 页面公布的指纹逐字比对。装了 GitHub CLI（`gh`）的人还可以额外核对构建来源证明：

```bash
gh attestation verify orca-board-v<version>-<target>.tar.gz --repo ng-organization/orca-board
```

### 盖章钥匙丢失或泄露怎么办

如果交办人的离线盖章私钥丢失或怀疑泄露：

1. 交办人重新生成新的带密码保护的 Ed25519 钥匙对（`pnpm run release:keygen -- --force`），把新公钥提交到 `apps/cli/src/release/release-signing.pub.pem`，并在新版本发布说明中公示新公钥指纹与换钥说明。
2. 已经装了旧版 `orca-board` 的机器仍认本地旧公钥，会自动拒绝由新钥匙签出的版本，不会静默接受。
3. 已经装了的人核对新公钥指纹无误后，先卸载（`orca uninstall`），再带新公钥的 `--expected-key-fingerprint` 全新安装换钥后的版本；之后的 `orca upgrade` 即可继续按新公钥验签。

## 许可证

orca-board 使用 GNU Affero 通用公共许可证第 3 版（AGPL-3.0-only），全文见 [LICENSE](LICENSE)。

欢迎在 GitHub 上提问题、报 bug、提建议；不接收外部贡献者的代码合并请求（PR）。
