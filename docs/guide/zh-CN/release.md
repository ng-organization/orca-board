[English](../en/release.md)

# orca-board 发版与签名密钥指南

本指南面向仓库维护者（交办人），说明如何生成并保管正式 Ed25519 发版签名密钥、打标签发版、本地盖章上传以及在密钥丢失或泄露时轮换。

## 首次生成正式发版公钥

正式发版密钥必须由维护者（交办人）本人操作，并在本机非 AI 终端执行。私钥文件绝不能进仓库，也绝不交给云端 CI。

```bash
pnpm run release:keygen
```

执行后会按交互提示设置至少 12 位的强密码，并生成：

- 加密私钥（PKCS#8 `ENCRYPTED PRIVATE KEY`）：默认落在 `~/.config/orca-board/release-keys/release-signing.key.pem`，目录权限 `0700`、私钥文件权限自动收紧为 `0600`。
- 固定公钥（SPKI PEM）：写入仓库的 `apps/cli/src/release/release-signing.pub.pem`，终端同时打印 64 位 SHA-256 指纹。

核对无误后，只提交公钥文件 `apps/cli/src/release/release-signing.pub.pem` 到主干分支；运行 `pnpm run release:fingerprint` 可随时复核指纹。

## 私钥离线保管与密钥库备份

- 私钥全程离线保管在维护者受保护账号下，权限保持 `0600`，不要复制到仓库目录、同步网盘或共享环境。
- 立即将加密私钥文件与对应密码分条备份到团队/维护者专用的离线密钥库（如密码管理器或硬件加密介质），避免单机故障导致无法继续发版。
- 日常使用前确认文件未变成软链且权限仍为 `0600`（签名工具在读取私钥前也会自动拦截权限过宽或落入仓库目录的路径）。

## 打标签、盖章与发布

1. 确认目标提交已在 `main` 主干，创建并推送语义化标签 `vX.Y.Z`（首次发版前可先在一个预发布测试标签上跑通整套流程）：

```bash
git tag v<version> main
git push origin v<version>
```

2. GitHub Actions 的 `release` 工作流会校验主干祖先关系与固定公钥，打包四个平台归档、导出 `install.sh`、生成 `SHA256SUMS.txt` 与 `release-manifest.json`，对压缩包、`SHA256SUMS.txt` 与 `install.sh` 一并签发构建来源证明（artifact attestation），随后创建草稿 Release。
3. 草稿就绪后，维护者在本机非 AI 终端执行盖章命令：

```bash
pnpm run release:sign -- --tag v<version>
```

命令会先核验草稿资产与构建来源证明，再从本地干净导出目标提交重打四个包并逐字节比对 `install.sh`；全部一致后才询问一次私钥密码，签出并先后上传 `release-manifest.sig.json` 与 `install.sh.sig`，全部上传完成后再公开该 Release。

## 验签 install.sh 与发布产物

公开后，可从正式地址下载脚本与独立签名并核对：

```bash
curl -fsSLO https://github.com/ng-organization/orca-board/releases/latest/download/install.sh
curl -fsSLO https://github.com/ng-organization/orca-board/releases/latest/download/install.sh.sig
```

用仓库公钥 `apps/cli/src/release/release-signing.pub.pem` 对 `install.sh` 与 `install.sh.sig` 执行 Ed25519 验签（OpenSSL 3+ 或 Node 26 二选一）：

```bash
openssl pkeyutl -verify -pubin -inkey apps/cli/src/release/release-signing.pub.pem \
  -rawin -in install.sh -sigfile install.sh.sig
```

```bash
node -e 'const c=require("node:crypto"),f=require("node:fs");process.exit(c.verify(null,f.readFileSync("install.sh"),c.createPublicKey(f.readFileSync("apps/cli/src/release/release-signing.pub.pem")),f.readFileSync("install.sh.sig"))?0:1)'
```

反例复核：把 `install.sh.sig` 或 `install.sh` 任意改动 1 个字节后重跑上述验签命令，必须返回失败退出码。也可另用 `gh attestation verify install.sh --repo ng-organization/orca-board` 核验构建来源证明。

## 私钥丢失或泄露时的轮换

若发版私钥丢失、遗忘密码或怀疑泄露，按以下步骤轮换：

1. 备份旧私钥（若仍可读）并记录旧公钥指纹与最后使用版本号。
2. 在维护者本机非 AI 终端执行强制重新生成：

```bash
pnpm run release:keygen -- --force
```

3. 按上述办法将新私钥离线备份进密钥库，只把新公钥提交到 `apps/cli/src/release/release-signing.pub.pem` 并合入主干。
4. 发布换钥公告，明确列出旧公钥停用时间、新公钥 64 位 SHA-256 指纹与受影响版本，并用新密钥发布新版本。
5. 已经装了旧版 `orca-board` 的机器仍认本地旧公钥，会自动拒绝新密钥签出的升级包；需先核对新公钥指纹，执行 `orca uninstall` 卸载后再带 `--expected-key-fingerprint` 重新安装新版。
