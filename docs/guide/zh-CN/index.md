[English](../en/index.md)

# orca-board 使用指南

本指南介绍如何在 Linux（`x86_64`、`aarch64`）与 macOS（`arm64`、`x86_64`）上安装、配置、体检、升级、退回以及卸载 `orca-board`。

## 一键安装与核对公钥指纹

`orca-board` 全部装入家目录（默认位于 `~/.local/share/orca-board` 与 `~/.local/bin/orca`），安装管道内绝不执行 `sudo`。

运行 `install.sh` 并传入官方 GitHub Release 页面公布的 Ed25519 发版公钥 SHA-256 指纹完成安装与硬比对：

```bash
curl -fsSL https://github.com/ng-organization/orca-board/releases/latest/download/install.sh | sh -s -- --expected-key-fingerprint <64位十六进制公钥指纹>
```

`install.sh` 的安全校验流程：

- 先核对 `SHA256SUMS.txt` 摘要，再在解包前扫描全部 `tar` 归档条目，发现越界路径、软链逃逸、硬链接或特殊设备文件立即拒装，绝不先解包落盘。
- 在执行待装包内任何程序之前，由包外系统工具独立计算、打印并硬比对 `--expected-key-fingerprint` 公钥指纹。当宿主机已有 `node` 或 OpenSSL 3+ 时，在执行包内任何程序前于包外完成 `release-manifest.sig.json` Ed25519 验签，可拦截被替换的恶意包。若宿主机既没有 `node` 又没有 OpenSSL 3+（如裸机 macOS 仅带 LibreSSL），没有包外验签器，只能退回用待装包自带的 `node` 自查——此时首装只靠发行源本身加 HTTPS，包外指纹比对防不了换包（攻击者可原样带上真公钥骗过指纹比对、再用包自带的 `node` 跳过验签）；需要真正的首装独立防换包保护，请先安装宿主机 `node` 或 OpenSSL 3+。首次安装完成后，所有后续重装与 `orca upgrade` 均改用本地已装的 `current/bin/node` 与钉死公钥验签，不再信任待装包自带程序，并拒绝 `releaseSeq` 降级包。
- 原子切换 `current` 软链、写入 `~/.local/bin/orca` POSIX 包装启动脚本（若不在 `PATH` 中请按终端提示加入）与 `install-receipt.json` 收据。自动化脚本可传 `--no-setup` 跳过后续提示。

## 首次配置与接管现有源码服务

安装完成后运行初始化引导（脚本环境可加 `--non-interactive`）：

```bash
orca setup
```

`orca setup` 会依次检查 `herdr-core`（`hc >= 0.1.23`）与本机已装 AI 程序（不发任何外网请求查登录态），从版本包内置快照安装 `git` / `gh` 防泄露替身（绑定独立运行时 `~/.local/share/orca-board-shims/runtime/node` 与固定版本 `gitleaks`），将未解析的稳定命令路径写入 `~/.config/orca-board/config.toml`，安装后台常驻服务（Linux `systemd --user` 或 macOS `launchd`；macOS 13+ 会弹出显示名为 “Node.js Foundation” 的「后台项目」系统提示，请保持开启），检查可选的 Tailscale HTTPS 接入，并引导配对首台设备（`orca pair` 或 `orca open`）。

如果这台机器此前一直从本地源码检出目录手工运行后台服务，可原位平滑接管迁入，完整保留现有数据库、自定义环境变量与已配对设备：

```bash
orca setup --adopt --from-checkout /path/to/orca-board
```

`orca setup --adopt` 会先备份原服务文件与 SQLite 数据库，就地从干净的 `origin/main` 检出仅打包当前本机平台，将服务启动入口重写为 `<install_root>/current/bin/node`，并核对新服务 `buildId` 与关键表数据一致。

## 全面体检（orca doctor）

随时运行只读体检（不改任何文件、不发外网请求），一次核查收据与目录完整性、三层配置与编排默认表、防泄露替身、常驻服务健康与 `buildId` 一致性、SQLite `user_version` 与备份状态以及 Tailscale 状态：

```bash
orca doctor
orca doctor --json
```

## 看额度

看板「额度」页按 AI 程序分组展示各账号的 5 小时与 7 天用量。`orca-board` 本身不保存登录凭证，也不直接调用私有接口，而是通过本机已安装的查询工具读取额度：

- **自动探测与写入**：运行 `orca setup` 时会自动检查本机已安装且认得的额度查询工具，将对应命令写入 `~/.config/orca-board/config.toml`（已有配置不会被覆盖）。
- **只读核查**：随时运行 `orca doctor` 检查各 AI 程序的额度工具是否就绪，不会改动任何文件，也不发外网请求。
- **安装公开查询工具**：若本机尚未安装公开查询工具，看板「额度」页与 `orca doctor` 会直接给出工具名与安装命令。例如 Claude Code 可安装公开工具 `claude-swap`（命令名 `cswap`）：

```bash
uv tool install claude-swap
orca setup
```

安装完成后运行 `orca setup`，再在看板「额度」页点「刷新」即可看到用量。

- **暂无公开查询工具的程序**：部分 AI 程序（如 Codex，或未提供公开安装命令的工具）在未配置命令时，看板与 `orca doctor` 会如实显示「暂时没有公开的查询工具」，并不代表配置出错。
- **手动配置 `quota_command`**：如需接入自定义脚本或指定查询命令，可按 ADR 0027 在 `~/.config/orca-board/config.toml` 中手动配置 `quota_command`（以下均为示例假值）：

```toml
[providers.claude_code]
quota_command = ["cswap", "list", "--json"]
```

## 角色读取密钥的限制与已知边界

`orca-board` 拉起 Claude Code 与 `agy` 角色时，会自动按同一份常见密钥位置名单下发读取禁止项（涵盖 SSH、云与集群、包仓库、浏览器资料与钥匙串、各 AI 程序及本产品登录凭证，以及所有文件名以 `.env` 开头的文件，仅保留 `.env.example`、`.env.sample`、`.env.template` 三个样例可读）；对 `agy` 角色还会将验收角色的文件写入收窄到工作目录内，并在启动设置中明写关闭工作目录以外的访问（`allowNonWorkspaceAccess: false`）。

这项保护有以下代价与已知边界：

- **`.env` 前缀规则的代价**：凡是文件名以 `.env` 开头且不是 `.env.example`、`.env.sample`、`.env.template` 的文件一律拒绝读取，因此项目里的 `.environment` 以及已放进版本库的 `.envrc`，Claude Code 与 `agy` 角色也都读不到（属于「版本库内已跟踪文件照旧可读」的例外）。
- **`agy` 工人放行的命令仍可能读到密钥**：`agy` 目前尚未开启终端沙箱，`agy` 工人自动放行的命令（如 `git`、`pnpm`）仍可能把密钥文件内容带出来，需等沙箱支持落地（#1496）。
- **角色启动后才新建的密钥可能读得到**：`agy` 的文件禁止项不支持通配符，按文件名识别的密钥由启动前扫描当时已存在的文件逐条生成绝对路径；`agy` 角色启动之后才新建的此类密钥文件在当次运行中可能仍读得到。
- **Codex 角色暂未拦截**：使用 Codex 启动的角色目前还挡不住这份密钥位置名单（#1556）。

## 升级与退回上一版

支持从官方签名 GitHub Release 升级，也支持在开发机上从干净的本地 `origin/main` 检出直接打包升级：

```bash
# 检查或安装官方签名新版本
orca upgrade --check
orca upgrade

# 从已合入 origin/main 的干净本地检出打包升级当前平台
orca upgrade --from-checkout /path/to/orca-board
```

停止现行服务前，`orca upgrade` 会先在暂存目录完成离线预检（试跑 `orca --version`、校验 `config.toml` 与编排表、在 `VACUUM INTO` 临时副本上试跑数据库迁移、提前列出默认模型表变更）。切换 `current` 并拉起新服务后，强制核对 `/health`（新进程 PID、`buildId`、`releaseVersion`）与看板首页静态入口资源一致；任一步失败会自动停新服并恢复升级前备份与上一版程序。

如需手动退回上一版（含退回 `--adopt` 迁入前的原服务），恢复升级前数据库备份并将当前库另存为 `backups/pre-rollback-<时间戳>.sqlite`：

```bash
orca upgrade --rollback
```

## 卸载与防泄露替身独立保留说明

卸载常驻服务、按端口精准撤回指向本服务的 `tailscale serve` 转发、删除 `~/.local/bin/orca` 与 `<install_root>` 程序目录：

```bash
# 默认卸载：保留配置、已配对设备、SQLite 数据库、备份与日志
orca uninstall

# 彻底清理：确认后一并删除配置、凭证、数据库、备份与日志
orca uninstall --purge
```

无论执行 `orca uninstall` 还是 `orca uninstall --purge`，命令都会一律跳过并原样保留全部防泄露组件：`~/.local/bin/git`、`~/.local/bin/gh`、`~/.local/share/orca-board-shims/`（含独立运行时 `runtime/node` 与 `bin/gitleaks`）、`~/.config/orca-board/gitleaks-private.toml` 以及 `~/.config/orca-board/owner-quote-exclude.txt`。由于替身绑定的是独立运行时 `runtime/node`，删空 `<install_root>` 后整机 `git push` 与 `gh` 外发防泄露检查依旧完好可用。放松或撤除防泄露必须由交办人单独决定：若确需撤除防泄露替身，请单独手动删除 `~/.local/bin/git`、`~/.local/bin/gh` 与 `~/.local/share/orca-board-shims/`。
