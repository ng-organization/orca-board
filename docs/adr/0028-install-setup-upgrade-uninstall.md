# 给别人装：安装、检查、升级、退回与卸载

本页定下「给别人装」（工单 #101、#102，照决定第 101 条取代第 63 条的先后安排，纳入编排工期第 5 步 #783 并行推进；遵守决定第 9、50、53、61、65、67、70、76、88、94、96、101 条）的完整落地方案，使任何人在任意 Linux 或 macOS 设备上用一条安装脚本即可装好看板与编排默认配置，经 `orca setup`、`orca doctor`、`orca upgrade`、`orca upgrade --rollback`、`orca uninstall` 完整闭环，同时支持交办人现有开发机从手工升级平滑切换过来，并根治后台服务、Tailscale 探活与备份轮转中的已知隐患。

**与 [ADR 0019](0019-segment-8-install-upgrade.md) 的关系**：
- **保留**：自带官方 Node 26 的四平台版本包（#100 已合入打包与 Ed25519 交办人盖章）、家目录安装且管道不跑 `sudo`、平时零外联（仅手动 `orca upgrade` 联网）、升级前 `VACUUM INTO` 备份与失败自动退回、按端口精准撤回 `tailscale serve`、默认卸载保留数据。
- **更新与取代**：删去已废弃的 AI 单独账号与「AI 终端拒跑」条款（决定第 61、67 条）；吸收开工前双平台实测（#99）、Tailscale App 自动查找（#660）、后台重启按存活等待（#761）与编排三张默认表及推送前防泄露替身随包发布（#746、ADR 0026、决定第 96、101 条）；新增本机检出打包升级来源、`orca setup --adopt` 接管迁入、停服前预检、两种备份分离轮转、统一构建号生效核对、Tailscale 探活保活与重启缓存，以及覆盖新位置的测试隔离守卫。

## 装到哪与发行形态

1. **目录布局（全部落在家目录，统一环境变量与隔离规则）**：
   - 程序安装根统一只认一个环境变量 `ORCA_INSTALL_ROOT`：
     - 正常模式默认 `<XDG_DATA_HOME>/orca-board`（即 `~/.local/share/orca-board`）；
     - 隔离运行模式（设置了 `ORCA_HOME` 或 `ORCA_ISOLATED_RUN=1`）时，安装根默认自动跟随 `<ORCA_HOME>/install`，启动器目录跟随 `<ORCA_HOME>/bin`，**推送前防泄露替身目标也一律跟随 `ORCA_HOME`**（`git` / `gh` 替身落 `<ORCA_HOME>/bin/git`、`<ORCA_HOME>/bin/gh`，替身快照与配套 `gitleaks` 落 `<ORCA_HOME>/shims`），**绝不回落到交办人的 `~/.local/share/orca-board`、`~/.local/bin`（含 `orca`、`git`、`gh`）或 `~/.local/share/orca-board-shims`**（决定第 65 条④）。
   - 安装根内部结构：
     - `versions/<version-id>/`：每个已安装版本独占目录（正式版为 `<version>`，本机检出打包版为 `checkout-<shortSha>`），内含官方 Node 26 `bin/node`、入口 `bin/orca`、`app/`（含编排默认三张表与内置推送前防泄露替身快照）、`release-metadata.json`、`LICENSE`、`THIRD-PARTY-NOTICES.md`、`NODE_LICENSE`。
     - `current` -> `versions/<version-id>`：相对路径符号链接，一律通过「同目录建临时符号链接 + 原子 `rename`」切换，禁用 `ln -sfn`（#99 实证 macOS `ln -sfn` 并发出现 3,950 次 `ENOENT`，`symlink + rename` 为 0 次）。
     - `install-receipt.json`：记录安装方式（`standalone` 或外部托管）、安装来源（`release` 或 `checkout`）、来源仓库、启动器路径与首次安装时间；参考 `uv` / `cargo-dist` 收据模式，若检测当前运行路径来自外部包管理器（如 Homebrew `/Cellar/`、Nix `/nix/store/`、系统 `/usr/`）或收据标记为外部托管，`orca upgrade` 与 `orca uninstall` 直接拒绝并提示改用对应包管理器命令。
     - `upgrade.lock`：升级、退回、卸载与接管共用的互斥锁文件（`O_CREAT | O_EXCL` 写 PID 与时间戳，检测死进程自动回收）。
     - `staging/`：同文件系统临时下载、解包与预检目录（确保 `rename` 原子落位）。
   - 薄启动器：`~/.local/bin/orca`（或 `$ORCA_BIN_DIR/orca`，隔离模式下为 `<ORCA_HOME>/bin/orca`），**必须是小型 POSIX shell 包装脚本，不可做成符号链接**（因版本包内 `bin/orca` 按 `$0` 所在目录定位自带 `node`，软链到 `~/.local/bin/` 会找不到 `node`）；脚本通过 `exec` 调用 `<install_root>/current/bin/orca "$@"`。安装后若检测到启动器目录不在 `PATH` 中，打印明确的 shell 配置提示。
   - 数据、配置与状态目录沿用 `packages/host-runtime/src/paths/data-locations.ts` 既有约定，保证现有配对设备与对话数据位置不变：
     - 配置与凭证：`~/.config/orca-board/`（`config.toml`、`owner-credential.json`、防泄露私人词配置 `gitleaks-private.toml`、原话排除表 `owner-quote-exclude.txt`）。
     - 业务数据与备份：`~/.local/share/orca-board/orca-board.sqlite`、`backups/`（两种备份按前缀分开命名、分开轮转，见下文）。
     - 运行状态与日志：`~/.local/state/orca-board/`（`logs/`、`server.lock`、`upgrade-state.json`、`tailscale-host-cache.json`、`adopt-backup/`、systemd `.env`）。
2. **随包携带编排默认三张表与防泄露替身（#746 / ADR 0026 / 决定第 96、101 条）**：
   - 仓库默认编排表位于 `packages/host-runtime/src/config/orchestration-tables.toml`（与 `defaults.toml` 同级，已合入主干 `b04b98a3`）。打包流程按仓内包依赖闭包复制 `packages/host-runtime/src/` 非测试文件，并在 `validateStagedAppTree` 中把 `orchestration-tables.toml` 纳入必含清单，确保版本包自带默认表。
   - 推送前防泄露替身快照（`git` / `gh` 替身代码与清单摘要）同步打入版本包，不再要求装的人拥有源码仓库；`orca setup` 自动安装替身，`orca upgrade` 在替身快照内容或 Node 版本变更时执行原子更新（失败则保留旧版运行时与旧版替身继续拦截，不出现无替身空档），从而真正兑现「装完即可对任意项目开启编排，含跨设备派活」。**托管安装写入替身的 Node 路径必须是受保护替身目录下的独立稳定运行时 `<shimsDir>/runtime/node`**（安装或刷新替身时将版本包 `bin/node` 解开软链后同盘优先硬链接、跨盘原子复制放入 `<shimsDir>/runtime/node`，并将 `nodeVersion` 记入替身快照 `manifest.json` 算进 `ORCA_BOARD_SHIM_DIGEST`；严禁写死 `versions/<某版>/bin/node`，也不借用随卸载删空的 `<install_root>/current/bin/node`，保证卸载删空 `<install_root>` 后整机 `git` / `gh` 替身依旧完好可执行）；清理更早旧版本目录前再额外核对已装替身脚本未引用待删目录，双保险守住推送检查。交办人当前从源码仓库安装的替身，待版本包就绪后单独做一步平滑切换。
   - 发版仓库地址统一读取 `packages/contract/src/release/release.ts` 的 `RELEASE_REPOSITORY`（#794 合入后为 `ng-organization/orca-board`），测试时可通过 `ORCA_RELEASE_BASE_URL` / `ORCA_RELEASE_REPO` 覆写。

## 测试隔离硬守卫（决定第 65 条④）

- `packages/host-runtime/src/paths/owner-copy.ts` 的 `findOwnerCopyCollisions` 补充覆盖所有新位置：交办人的默认安装根、`current`、`versions/`、`install-receipt.json`、`upgrade.lock`、`upgrade-state.json`，默认启动器路径 `~/.local/bin/orca`，以及**推送前防泄露替身目标（`~/.local/bin/git`、`~/.local/bin/gh`、`~/.local/share/orca-board-shims`）**。
- 在 `ORCA_ISOLATED_RUN=1` 或设置了 `ORCA_HOME` 时，CLI 任何安装、升级、退回、卸载、接管命令及替身安装逻辑若触及上述交办人默认位置（或交办人的真实 `gitleaks-private.toml` / `owner-quote-exclude.txt`），启动即直接报错退出。
- `tools/release/install/install.sh` 自身在 `ORCA_ISOLATED_RUN` 非空时校验目标安装目录与启动器路径绝不落入 `$HOME/.local/share/orca-board` 或 `$HOME/.local/bin`，命中即失败退出，不因它是 shell 脚本而绕过隔离守卫。

## 安装脚本、`orca setup` 与 `orca doctor`

1. **安装脚本（`tools/release/install/install.sh`）**：
   - POSIX `sh` 编写，支持 `curl -fsSL <url> | sh` 及 `--version vX.Y.Z`、`--install-dir`、`--bin-dir`、`--expected-key-fingerprint <sha256>`、`--no-setup`。
   - 仅支持 Linux (`x86_64`, `aarch64`) 与 macOS (`arm64`, `x86_64`)（决定第 50 条②）；只写家目录，**管道里绝不运行 `sudo`**，不附带统计查询参数（决定第 50 条⑤）。
   - **信任边界与解包前扫描（按 ADR 0019 与 #925 审查决定）**：
     - 下载压缩包与 `SHA256SUMS.txt`、`release-manifest.json`、`release-manifest.sig.json` 到临时目录；兼容 Linux `sha256sum` 与 macOS `shasum -a 256` 校验包摘要。
     - **先扫条目再解包**：调用 `tar -tvzf` 检查全部归档条目，发现 `..`、绝对路径、硬链接、设备或管道文件、越界软链或规范化后重复路径即直接拒绝，**绝不在扫描前解包或执行包内任何程序**。
     - **首装包外指纹核对与优先包外 Ed25519 验签**：扫描通过解包后，在**执行待装包内任何程序（含 `bin/node`）之前**，`install.sh` 一律先用包外系统工具（`openssl base64 -d -A` / `base64` + `sha256sum` / `shasum -a 256`）直接解码 `app/apps/cli/src/release/release-signing.pub.pem` 并计算、打印 SPKI DER SHA-256 指纹；传入 `--expected-key-fingerprint` 时在包外直接硬比对，不符立即拒装，绝不运行包内任何文件。随后按顺序探测包外可信 Ed25519 验签器（宿主机 `PATH` 上已有的 `node`，或支持 `pkeyutl -verify -rawin` 的 OpenSSL 3+），在执行包内任何程序前完成 `release-manifest.sig.json` 验签及文件名、摘要、体积核对。仅在既无宿主机 `node` 又无支持 Ed25519 的 OpenSSL（如裸机仅自带 LibreSSL 3.3.6 的 macOS）时，由于没有包外验签器，首次安装只能退回用待装包自带的 `bin/node` 自查并打印诚实提示——此时首装只靠发行源本身加 HTTPS，包外指纹比对防不了换包（攻击者可原样带上真公钥骗过指纹比对、再用包自带的 `node` 跳过验签）；需要真正的首装独立防换包保护，需先安装宿主机 `node` 或 OpenSSL 3+；首次安装完成后，所有后续重装与 `orca upgrade` 均改用本地已装节点与钉死公钥验签，不再信任待装包自带程序；试跑 `--version` 通过且 `release-metadata.json` 携带合法 `buildId` 后，原子移入 `versions/<version>/`、原子切换 `current`、写 `install-receipt.json` 与 `~/.local/bin/orca` 包装脚本。
   - **已装机器重跑防降级**：若 `<install_root>/current` 已存在，安装脚本必须先在包外核对已装公钥指纹，再用本地已装版本的 `current/bin/node` 与钉死公钥对新包做真正的 Ed25519 验签，并校验 `candidate.releaseSeq >= installed.releaseSeq`（旧版直接拒绝，退回一律走 `orca upgrade --rollback`），绝不先执行新包任何代码，堵住 `install.sh --version <旧版>` 绕过防降级。
   - 仅在交互式 TTY 且未传 `--no-setup` 时引导继续执行 `orca setup`。
2. **`orca setup`（分步检查、幂等可重跑、零多余外联）**：
   - 支持 `--non-interactive`、`--adopt`、`--skip-service`、`--skip-tailscale`、`--skip-pair`、`--orca-home <dir>`、`--json`。
   - 逐项检查并引导 7 项：
     1. **`herdr-core` (`hc`)**：查命令在不在且版本 `>= 0.1.23`（对齐 ADR 0026）；缺或过旧时打印官方安装或升级命令由装的人自行执行，不替人跑未钉死校验值的在线脚本。
     2. **AI 程序**：按配置查已装 AI 命令行程序（`claude`、`agy`、`codex` 等）在不在，**不发任何网络请求查登录状态**（决定第 50 条⑤）；至少一家可用即通过，仅装一家时按决定第 50 条③输出提醒。
     3. **推送前防泄露替身与 `gitleaks`**：检查 `gitleaks` 版本是否匹配仓库钉定版本，缺失时按钉定 SHA-256 下载并装入受保护替身目录（正常模式 `~/.local/share/orca-board-shims/bin/gitleaks`，隔离模式 `<ORCA_HOME>/shims/bin/gitleaks`，不随 `orca uninstall` 删除）；将版本包 `bin/node` 同盘优先硬链接（否则原子复制）装入 `<shimsDir>/runtime/node`，并从版本包内置快照安装或核对本机 `git` / `gh` 防泄露替身（替身 `ORCA_BOARD_NODE_BIN` 与 `exec` 一律绑定稳定路径 `<shimsDir>/runtime/node`，且将 `nodeVersion` 写入快照 `manifest.json` 纳入摘要）与私人词配置引导。
     4. **稳定命令路径写入配置**：将探测到的 `hc`、AI 程序、`tailscale`、`gitleaks` 的**未解析稳定入口路径**写入 `config.toml`（不覆盖已手写的配置，不调用 `realpath` 解开到带版本号目录，避免对方一升级服务就失效，见 #99）；服务启动环境照旧保留 `~/.local/bin`、`/opt/homebrew/bin` 兜底。
     5. **常驻服务（含 Linux linger 与 macOS 后台项目提示）**：
        - Linux：查 `loginctl show-user <uid> -p Linger`，为 `no` 时先非交互尝试 `loginctl --no-ask-password enable-linger`（3 秒超时，#99 实测默认 SSH polkit 放行）；被拦时并入一次性明文 `sudo` 脚本路径，由装的人审阅后自己执行。
        - macOS：安装 LaunchAgent 前明确提示：macOS 13+ 会弹出「后台项目」系统提示且显示名是 **“Node.js Foundation”**，切勿关闭（#99 实测）。
     6. **Tailscale（手机访问可选）**：复用 #660 只读检查（带 `TAILSCALE_BE_CLI=1` 与 macOS App 查找）；未开 HTTPS 时绝不运行会卡死的 `tailscale serve`，改为给出开启指引并提醒「HTTPS 证书会进公开证书透明日志，机器名勿用真名」（ADR 0014 / 0019）；Linux 的 `tailscale set --operator=$USER` 并入同一份明文 `sudo` 脚本。
     7. **配对第一台设备**：服务健康后引导运行 `orca pair`（手机）或 `orca open`（本机浏览器）。
3. **`orca setup --adopt [--from-checkout <路径>]`（平滑接管从源码检出手工安装的服务）**：
   - 面向交办人现有开发机（在正式版尚未发布、在用库跟着主干走时，可直接从检出目录运行 `node apps/cli/src/bin.ts setup --adopt --from-checkout <路径>` 一步完成打包并接管）：
     1. 检查现有 launchd plist 或 systemd unit，将原服务文件与原环境变量原样备份到 `<stateDir>/adopt-backup/`；把原服务中自定义环境变量完整带到新服务——明确保留端口、数据与 XDG 位置及外部命令覆盖（`ORCA_PORT`、`ORCA_DATA_DIR`、`ORCA_STATE_DIR`、`ORCA_LOG_DIR`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_STATE_HOME`、`ORCA_HC_BIN`、`ORCA_TAILSCALE_BIN`、`ORCA_TAILSCALE_APP_BIN`、`HC_SESSION`），仅剔除指向旧检出程序的路径覆写（如 `ORCA_BOARD_DIST_DIR`）；
     2. 先做一次 `VACUUM INTO` 原子备份到 `backups/upgrade-before-adopt-<ts>.sqlite`；
     3. 若传入 `--from-checkout <路径>`，校验该检出工作树干净且当前提交已在 `origin/main` 祖先链上，就地干净导出并打包本机平台到 `versions/checkout-<shortSha>/`、原子切 `current`、写 `install-receipt.json`（`source: "checkout"`）与 `~/.local/bin/orca` 包装脚本；若未传 `--from-checkout` 且当前运行库 `user_version` 高于正式版，明确提示改用 `orca setup --adopt --from-checkout <路径>`，不盲目覆盖旧服务文件；
     4. **重写服务文件**：用新的托管服务模板覆盖 plist / unit，使 `ProgramArguments` / `ExecStart` 指向稳定未解析路径 `<install_root>/current/bin/node` 与 `<install_root>/current/app/apps/server/src/index.ts`（并带 `ORCA_INSTALL_ROOT` 及第 1 步继承的环境变量），彻底脱离旧检出目录；
     5. 拉起新服务并核对非空 `buildId` 一致、且打开的是同一个数据库（比对关键表行数如 `devices`、`agent_records` 与迁入前一致，防止误开新空库）；
     6. 将「旧服务文件原件 + 迁入前备份库」登记为上一版记录；若接管任一步失败，先停新服务并自动恢复原服务文件与备份库，后续执行 `orca upgrade --rollback` 也识别该记录并可原样退回原源码检出服务。
4. **`orca doctor`（只读全面体检）**：
   - 不改任何文件、不发外部网络请求，尽量复用 #746 的设备检查模块（不另写一份 `hc` / `gitleaks` / 替身检查），输出中英文报告与 `--json`：
     - 安装完整性（收据、`current`、`release-metadata.json`、`bin/node`、无外部包管理器冲突、是否存在未完成的 `upgrade-state.json` 残局）；
     - 三层配置与编排默认表校验（出错报行号与修法）；
     - 依赖命令与路径有效性（`hc`、AI 程序、`gitleaks`、防泄露替身、已记路径未指向失效版本目录）；
     - 常驻服务健康与构建号一致性（`/health.buildId` 与当前 `current` 一致，抓出装了新版却跑旧进程）；
     - SQLite 可读性、`user_version` 与两种备份状态；
     - Tailscale 状态与 `ts.net` Host 识别（不泄露真实域名与本机路径）。

## 后台常驻服务（macOS `launchd` 与 Linux `systemd --user`）

1. **稳定未解析路径，且不覆盖看板静态目录**：
   - 托管安装下，systemd unit 与 launchd plist 一律写入未解析稳定路径 `<install_root>/current/bin/node` 与 `<install_root>/current/app/apps/server/src/index.ts`，并写入 `ORCA_INSTALL_ROOT=<install_root>`（修 #99 坑 3）。
   - **服务文件里绝不设置 `ORCA_BOARD_DIST_DIR=<install_root>/current/...`**：服务端默认按自身所在版本目录的相对路径加载 `apps/board/dist`，保证后台进程与看板页面壳永远是同一个版本，不会出现链接已切但旧进程发新看板的错配。
2. **macOS `launchd` 会话域与单实例实测（修 #99 坑 2）**：
   - 在默认登录桌面域（`launchd` 的 `Aqua` 图形会话域，区别于下文的无桌面 `user/<uid>` 域）下**不写 `Aqua`+`Background` 数组**（避免登录时桌面与后台会话双启抢锁），保持默认 `Aqua`；
   - 仅在确实回落到无桌面 `user/<uid>` 域时，才写入 `<key>LimitLoadToSessionType</key><string>Background</string>`，并在开工前用隔离临时 plist 真机核验单实例行为。
3. **彻底停服与等待旧进程退出（修 #99 坑 5）**：
   - 新增内部/CLI 彻底停服操作供 `upgrade` / `rollback` / `uninstall` 复用：
     - Linux：`systemctl --user stop <unit>` 后轮询确认 `ActiveState=inactive` 且主 PID 退出；
     - macOS：`launchctl bootout <domain>/<label>` 后轮询确认 `launchctl print` 消失**并且**原先记录的 `previousPid` 真正退出（`kill(pid, 0)` 返回 `ESRCH`）且 `server.lock` 已释放，杜绝 520ms 异步退服竞态。
   - 重启健康等待统一复用 #761 已合入的 `waitForServiceReady`（默认 60 秒、已退出快速失败），并将 #660 的 `settleInstalledTailscaleHost` 同步用于 `orca service restart`。

## 升级（`orca upgrade`）、两种来源与生效核对

将现有手工升级流程（拉最新代码、装依赖、构建看板、重启服务、核对发出的构建资源一致）产品化为统一升级流水线，支持两条严格隔离的包来源：

1. **两条来源（共用同一套停服、预检、备份、切换、核对、退回流程）**：
   - **正式版来源（默认，`orca upgrade [--check] [--version vX.Y.Z] [--archive ... --manifest ... --signature ...]`）**：
     - 仅手动执行时联网查询 GitHub Release；外部包管理器托管直接拒绝；
     - 用本地已安装的钉死公钥做 Ed25519 离线验签、校验 sha256 与体积、拒绝 `releaseSeq <= installedSeq` 的降级包、经 `extractVerifiedReleaseArchive` 安全扫描解包。
     - 两条来源在代码入口上物理分离，**不提供「跳过签名」的标志**。
   - **本机检出打包来源（`orca upgrade --from-checkout <路径>`）**：
     - 满足交办人高频跟主干升级（决定第 76 条），无需每次修小问题都打四平台包和离线盖章；
     - 若检测到本机常驻服务尚未接管（仍指向旧源码检出路径而非 `<install_root>/current/bin/node`），拒绝直接升级并明确引导先运行 `orca setup --adopt --from-checkout <路径>`（由接管流程备份旧 plist/unit 并重写服务文件指向 `current`），避免重启仍跑旧检出导致构建号不匹配；
     - 只接收工作树干净且当前提交已在 `origin/main` 祖先链上的检出（默认校验，防把未合入脏分支装进常驻服务）；
     - 干净导出并用现有 `tools/release` 打包管线**仅打本机当前平台**一个包（版本目录名为 `checkout-<shortSha>`），不验 Ed25519 签名、不推高正式版防降级序号，但同样写入非空构建号并走完全相同的后续流程。
2. **统一构建号（与 #704 共用一份单一来源）**：
   - 构建看板时生成单一构建号 `buildId`（写入静态构建元数据与 `release-metadata.json`，正式版与本机检出打包版都必有非空值）；
   - 后台 `/health` 返回非敏感字段：`buildId`、`releaseVersion`（正式版为版本号，检出打包版为 `checkout-<shortSha>`）、`releaseSeq`（正式版为正整数，检出打包版为 `null`）；
   - 看板页面壳切回前台比对构建号与自动刷新（决定第 88 条）留在 #704 实现，**直接复用这份 `buildId`，不造两套字段，也不与 #704 重复改动看板前台唤醒代码**。
3. **停服前预检（在 `staging/` 中不停服完成）**：
   - 获取 `upgrade.lock` 互斥锁，将新版本解包并 `fsync` 到 `<install_root>/staging/<id>/`；
   - 在**不停止现行服务**的情况下，调用新版本自带 Node 执行四项离线预检（任一项失败直接清理 `staging/` 并报错，现行服务零中断）：
     1. 试跑 `bin/orca --version` 核对可执行；
     2. 用新版配置校验器检查交办人的 `config.toml` 与编排配置表，报错精确到行号（决定第 40 条）；
     3. 用 `VACUUM INTO` 导出一次性临时只读副本，在副本上试跑新版数据库迁移，确认迁移无错；
     4. 比对新旧编排默认表，若有模型编号变化提前列出（决定第 94 条⑤：对不上会停，提前告知免得下次起工作组卡住）。
   - 交互模式下展示版本变更摘要与默认表变化，经确认后才进入停服切换（非交互需 `--yes`）。
4. **停服、备份、单事务迁移与原子切换**：
   - 原子移入 `versions/<version-id>/`；若新版包内推送前防泄露替身摘要变化，准备原子更新替身（失败则保留旧替身照常工作）。
   - 彻底停止常驻服务并确认旧 PID 退出（绝不碰 `herdr-core` 里运行中的 AI）。
   - 获取库排他锁，执行升级前原子备份：`VACUUM INTO '<backupsDir>/.upgrade-before-<from>-<ts>.sqlite.tmp'` → `fsync` → `chmod 0600` → 原子 `rename` 为 `backups/upgrade-before-<from>-<ts>.sqlite` → 目录 `fsync`。
   - **两种备份分离命名与轮转**：
     - 升级前备份：`upgrade-before-*.sqlite`，仅由 `orca upgrade` 轮转（留最近 3 份）；
     - 服务端启动迁移前备份：`migration-v*.sqlite`，仅由服务端迁移逻辑轮转（留最近 3 份）；
     - **任何轮转都必须保护 `upgrade-state.json` 当前引用的备份以及最近一次升级前备份，绝不删除**。
   - 写入 `<stateDir>/upgrade-state.json`（记录原版本/旧服务备份、目标版本、升级前备份路径与阶段）。若升级中途被 `SIGKILL`，下一次运行任意 `orca` 命令都会检测到未清理的 `upgrade-state.json` 并提示继续完成（`--resume`）或退回（`--rollback`）。
   - 数据库迁移：在 `sqlite-migrations.ts` 中将全部待执行迁移包入**单个 `BEGIN IMMEDIATE ... COMMIT` 事务**（失败整批回滚，不留半截中间版本），迁移前备份同样采用临时文件 `fsync` + `rename`；沿用现有 `PRAGMA user_version > targetVersion` 拒开守卫防止旧程序打开新库（见「考虑过的做法」）。
   - 同目录建临时软链 + 原子 `rename` 切换 `current` 并 `fsync` 目录。
5. **拉起新版并做三项生效核对**：
   - 拉起常驻服务并用 #761 的 `waitForServiceReady` 等候健康，同时核对三项（正式版与检出打包版都强制核对）：
     1. `/health.ok === true` 且 `pid !== previousPid`；
     2. `/health.buildId === target.buildId` 且 `/health.releaseVersion === target.version`（正式版同时核 `releaseSeq`）；
     3. 请求本机 `GET http://127.0.0.1:<port>/` 抽取首页主 JS 入口，与新版 `versions/<version-id>/app/apps/board/dist` 一致。
   - 全部通过：清除 `upgrade-state.json`，保留当前版与上一版（删除更早旧版目录前，额外核对已装推送前防泄露替身未引用待删目录，若发现历史替身仍引用待删目录则跳过删除并告警，提示刷新到 `<shimsDir>/runtime/node`），释放锁。
   - 若本机启用了 Tailscale，额外经本机 Tailscale 入口核对一次 `/health`；不通时只打印原因与退回命令，不自动退回（机器忙时 `tailscale status --json` 偶发失败不应触发误退回）。
   - 若已配置远端设备，升级完成后运行一次设备版本核对（复用 #746 的 `orca device check`），列出因版本或替身摘要不一致会被拒派的设备。

## 升级失败自动退回与手动退回（`orca upgrade --rollback`）

1. **升级失败自动退回**：
   - 新版启动失败、迁移报错、健康检查失败或三项生效核对任一项不过时：
     1. **先彻底停掉新版常驻服务并确认进程退出**（防止 launchd 2 秒一次反复拉起抢库或刷迁移备份）；
     2. 用 `upgrade-state.json` 指向的升级前备份原子恢复 `orca-board.sqlite`（拷至同目录临时文件 → `fsync` → `rename` 覆盖，并清除残留 `-wal`、`-shm`）；
     3. 原子切换 `current` 回上一版（若为 `--adopt` 迁入失败，恢复 `<stateDir>/adopt-backup/` 原服务文件）；
     4. 重新拉起旧版服务并核对 `/health` 恢复正常；
     5. 清除 `upgrade-state.json`（若旧版恢复也失败则保留状态文件供手动处理），输出中英文失败原因与 `logDir`，返回非 `0`。
2. **手动退回上一版（`orca upgrade --rollback`）**：
   - 获取 `upgrade.lock`，读取上一版记录（支持常规 `versions/` 上一版，也支持 `--adopt` 留下的原源码服务文件备份）及对应的升级前备份。
   - 先固定打印中英文警告：「退回后，升级以来新配对的设备、已查看标记与对话变更会丢失；当前数据库会另存到 `<backupsDir>/pre-rollback-<ts>.sqlite`」，交互模式下要求确认（非交互需 `--yes`）。
   - **不去读取新库算差异**（新版或新库可能已损坏，或旧版读不了新库，ADR 0019）。
   - 彻底停服 → 将当前库另存为 `pre-rollback-<ts>.sqlite` → 用升级前备份原子恢复 `orca-board.sqlite`（清 `-wal`、`-shm`）→ 原子切回上一版（或还原旧服务文件）→ 拉起服务并核对 `/health` 匹配旧版。

## 卸载（`orca uninstall`）与防泄露保护（决定第 70 条）

1. **默认卸载清理什么**：
   - 获取 `upgrade.lock`；
   - 彻底停止并移除常驻服务文件（systemd unit/env 或 launchd plist）；
   - **按端口精准撤回 `tailscale serve`**：读取 `tailscale serve status --json`，仅筛选转发目标精确指向 `http://127.0.0.1:<orcaPort>` 或 `http://localhost:<orcaPort>` 的挂载点，逐条执行 `tailscale serve --https=<port> [--set-path=<path>] off`；**严禁调用 `tailscale serve reset`**，同一台电脑上其他转发一律不动；失败只记警告并打印手动命令；
   - 删除 `~/.local/bin/orca` 包装脚本（仅确认指向本安装根时删除）、`<install_root>/versions/`、`current`、`staging/`、`install-receipt.json`、`upgrade.lock`。
2. **默认保留什么**：
   - 保留 `~/.config/orca-board/`（配置、编排覆盖表、凭证、私人词配置、原话排除表）；
   - 保留 `~/.local/share/orca-board/orca-board.sqlite`（配对设备、已查看标记、记录）与 `backups/`；
   - 保留 `~/.local/state/orca-board/logs/`；
   - 绝不碰 `herdr-core`、运行中的 AI 终端与各 AI 自己的对话文件。
3. **任何参数下（含 `--purge` 与 `--yes`）绝不触碰防泄露替身及其依赖文件**：
   - 放松防泄露检查必须交办人单独点头（决定第 70 条），卸载命令绝不顺手撤掉防泄露，也不提供在卸载里询问撤替身的提示。
   - 无论默认卸载还是 `orca uninstall --purge [--yes]`，**一律跳过并保留**：本机 `git`/`gh` 防泄露替身、`~/.local/share/orca-board-shims/`（含替身所用的 `gitleaks`）、`~/.config/orca-board/gitleaks-private.toml`、以及 `~/.config/orca-board/owner-quote-exclude.txt`；卸载结束时明确列出跳过的受保护文件，并告知「推送前防泄露检查仍在生效，如需撤除请单独运行独立命令」。
   - `--purge` 列出其余待删目录（`config.toml`、`owner-credential.json`、`orca-board.sqlite`、`backups/`、`logs/` 等）并要求确认（或显式 `--purge --yes`）后删除。

## 根治 Tailscale 忙时 403 与配合手机重启重连

1. **Tailscale 探活保活、重启缓存与首次 `pending` 回 503**：
   - **现状根因**（`apps/server/src/adapters/tailscale/tailscale-host-resolver.ts`）：单次 `tailscale status --json` 超时 5 秒或瞬时失败时，`recordProbeFailure` 立刻将 `activeHosts` 清为空集，造成随后 30 秒内所有外网请求全部 403；重启刚起来时 `initialSettleGraceMs` 仅 150ms，首次探活未落定前外网请求同样命中 403。
   - **治本措施**：
     1. **区分明确下线与瞬时失败**：仅明确返回 `not_installed` 或 `not_running`（`Stopped` / `NeedsLogin` / `NoState`）时立即清空 `activeHosts`；遇瞬时失败（`exec_error` 超时、`command_failed`、`invalid_json`）且已有已知域名时，保留上次已知 `activeHosts`（与 `currentServeStatus`）进入宽限保活态并缩短退避快速复查（3s → 6s → 12s），连续失败达到宽限（如连续 5 次且超 120s）才撤销。
     2. **重启缓存与 `pending` 阶段回 503**：将上次成功认出的本机 `ts.net` 域名以 `0600` 权限写入 `<stateDir>/tailscale-host-cache.json`（不进日志与对外报错），后台重启后先按缓存放行并立即并发做首次真实探活；若无缓存且 `tailscaleHost.status === "pending"`，对尚未识别的外来 Host 返回 `503 Service Unavailable`（带 `retry-after: 1` 与可重试标记）而非 `403`，避免看板误判永久拒绝；同时将单次探活超时放宽到 `10_000ms`、`initialSettleGraceMs` 放宽到 `2_000ms`。
     3. `orca service restart` 复用 `settleInstalledTailscaleHost`，等待首次探活落定再宣告就绪。
2. **手机主屏幕 App 重启后连回与 #704 的分工**：
   - 看板端「切回前台比对构建号自动刷新」以及「处理后台冻结后可能半开的旧 SSE 连接」统一归口到 #704（或在 #704 合入后紧接补齐），并先按 #752 的 iOS 模拟器检查复现现象再改代码，不在本块抢改看板前后台唤醒代码，也不把读代码的推测当实测结论。
   - 本块在服务端给出稳定的前置条件：重启优雅关闭期返回 `503` + `retry-after: 1`、重启期间 Tailscale 缓存防误 403、`/health` 提供统一 `buildId` 与 `startedAt`。

## 考虑过的做法

### 1. 发行与安装方式
- **选：自带官方 Node 26 的四平台版本包 + 家目录 POSIX `install.sh`（沿用 #100 与 ADR 0019）**
  - 好处：锁死 Node 26 与纯 JS 依赖、零原生扩展、免 `sudo`、55 次 `SIGKILL` 实测零损坏、带 Ed25519 交办人盖章，并天然打包编排默认三张表与推送前防泄露替身。
- **不选 npm 全局包**：管不住 Node 26 版本、系统 Node 要管理员权限、实测原地覆盖中途被杀会装坏。
- **不选 Homebrew 作为主渠道**：官方 core 要求关掉软件自带升级且无 `node@26`，自建仓库需手动信任；仅通过收据与路径检测在外部托管时拒绝 `orca upgrade`。
- **不选 Node SEA / Bun 单文件**：Node SEA 仍属实验级、约 150 MB 且不支持 Intel Mac；Bun 与 ADR 0003 Node 运行时冲突且 macOS SQLite 行为不一致。

### 2. 交办人高频跟主干升级与正式发版的兼顾
- **选：正式版（强制 Ed25519 验签）与本机检出打包（`--from-checkout`，仅收 `origin/main` 干净提交、打本机平台）两条独立入口，共用同一套预检、停服、备份、切换、核对与退回流水线，配合 `orca setup --adopt` 平滑接管旧服务**
  - 好处：既满足决定第 53 条对外部正式版的严格签名，又让交办人一天多次跟主干升级（决定第 76 条）直接用上产品化 `orca upgrade`，彻底淘汰手工脚本。
- **不选「只有签名的正式版」**：每次修一个小毛病都要打四平台包并离线输密码盖章，导致交办人被迫停留在手工脚本，升级流水线得不到日常真机检验。
- **不选「加 `--skip-verify` 开关跳过签名」**：同一条下载路径留跳过开关会削弱防投毒防线，两条来源物理分离更安全。

### 3. 备份轮转与数据库向后兼容守卫
- **选：升级前备份（`upgrade-before-*`）与服务端迁移备份（`migration-v*`）分开命名、分开各留 3 份，且任何轮转保护当前 `upgrade-state.json` 与最近一次升级前备份；沿用现有 `PRAGMA user_version > targetVersion` 拒开守卫**
  - 好处：杜绝新版反复崩溃拉起刷掉升级前备份的致命竞态；沿用已有 `user_version` 守卫（#99 已实测 Node 26 全区间 SQLite 退回可读）即可挡住旧版误开新库，不再额外维护冗余 `min_readable_version` 元表（盲审建议采纳，省复杂度）。
- **不选「两处共用一个 3 份池」**：launchd 每 2 秒拉起崩溃新版时，不到 10 秒就会挤掉升级前备份导致自动退回失败。

### 4. 卸载与 `--purge` 对推送前防泄露替身及替身 Node 运行时的处理
- **选：任何参数（含 `--purge --yes`）一律跳过并保留防泄露替身、私人词配置、原话排除表、替身所用 `gitleaks` 与独立运行时 `<shimsDir>/runtime/node`，只打印独立撤除指引；替身从 `orca setup` 起就绑定 `<shimsDir>/runtime/node`（同文件系统优先硬链接版本包 `bin/node`，跨盘或受限时回落原子复制，并将 `nodeVersion` 算进替身快照摘要随 `orca upgrade` 同步刷新）**
  - 好处：与内置 `gitleaks` 同理，既不违背决定第 70 条（放松防泄露必须交办人单独点头）和「卸载绝不碰替身」的边界，又能在卸载彻底删空 `<install_root>` 后让整机 `git` / `gh` 替身继续正常跑起来，且同盘硬链接零额外磁盘占用。
- **不选 ①「替身绑 `<install_root>/current/bin/node`，卸载时留半截安装根保留 `current/bin/node`」**：留下半截安装根会让后续重装与 `orca doctor` 看到不完整的残局。
- **不选 ②「替身平时绑 `current/bin/node`，卸载时临时把 `node` 拷进 `<shimsDir>` 并改写替身启动脚本」**：直接违背「卸载绝不触碰防泄露替身」的本意，且卸载中途出错会改坏正在生效的替身。
- **不选 ③「替身绑 `current/bin/node`，卸载删空安装根后仅提示重装替身」**：卸载完成的瞬间 `<install_root>/current/bin/node` 消失，整机 `git` / `gh` 立刻返回 `127` 失效，所有仓库无法提交或推送。
- **不选「卸载时附带询问是否撤替身」或「`--purge` 整目录删 `~/.config/orca-board/`」**：配合 `--yes` 会静默撤掉防泄露或毁掉私人词配置。

### 5. 卸载时撤回 `tailscale serve`
- **选：读取 `tailscale serve status --json` 仅定位指向 `127.0.0.1:<orcaPort>` 的挂载点，用 `tailscale serve --https=<port> [--set-path=...] off` 精准关闭**
  - 好处：绝不影响同一台电脑上其他服务的转发。
- **不选 `tailscale serve reset`**：会清空整台机器上所有其他服务的 Tailscale 转发。

### 6. Tailscale 忙时探活失败与重启窗口
- **选：状态目录缓存上次域名 + 无缓存 `pending` 期回 503 可重试 + 运行中明确下线立即撤、瞬时失败保活 120s 并短退避复查**
  - 好处：同时消除重启瞬间与运行中高负载导致的 403 中断，且 Tailscale 真正关闭或登出时照旧秒级撤销。
- **不选「仅同一进程内保活」**：重启后首次探活落定前允许列表仍为空，外网请求还是会吃 403。
- **不选「写死配置文件不做周期探活」**：机器改名或关闭 Tailscale 时无法及时撤销旧域名。

### 7. 统一构建号与看板切回前台重连的分工
- **选：只定一份 `buildId` 放进打包元数据与 `/health`，看板端切回前台探活、破僵重连与换新统一归 #704（或排在 #704 后先复现再做）**
  - 好处：避免两张单改同一批看板文件、避免出现两套构建号。
- **不选「本块另造 `boardAssetId` 并重做一遍切回前台刷新」**：与 #704 和决定第 88 条重复且必然冲突。

## 盲审记录（决定第 8 条）

- 第 1 轮盲审（另一家模型 Claude 先独立设计再对照草稿）：结论「改了再过」，提出 9 条必须改（交办人开发机迁入与 `--from-checkout`/`--adopt`、与 #704 统一构建号且看板端不重复、两种备份分开命名轮转与退回前先停服、卸载/`--purge` 绝不碰防泄露替身与私人词配置、`setup` 安装并随 `upgrade` 原子更新替身、首次安装信任边界照实写且先 `tar -tvf` 扫条目再解包并防重装降级、对齐决定第 101 条取代第 63 条的先后、隔离守卫覆盖安装根与启动器含 `install.sh`、修正 ADR 标题/禁用词/移除仓外私人路径与内部组名）及 5 条建议（macOS `LimitLoadToSessionType` 不写双数组先实测、不设 `ORCA_BOARD_DIST_DIR=current` 且启动器只用包装脚本、Tailscale 重启缓存与 `pending` 503 与升级后 Tailscale 探测仅提示不自动退回、停服前四项预检与默认表变更提示及复用 #746 设备检查、拆细小单并标清与 #801 冲突排期及先复现再改看板）。
- 第 2 轮复审（同一审查模型只核 9 条必须改）：结论「还要改：第 1、5、8 条」（其余 6 条均已到位），指出三处细节：① 首次从交办人现有检出切入时需支持 `orca setup --adopt --from-checkout <路径>` 一步打包并重写指向旧检出的服务文件，且带走 `ORCA_DATA_DIR`/`XDG_*` 等环境变量；② 替身安装工具当前写死 `process.execPath`（解开后的 `versions/<ver>/bin/node`），连升两次不重装替身会删掉替身所指 `node`，需改指 `<install_root>/current/bin/node` 且删旧版本目录前核对无替身引用；③ 替身目标（`~/.local/bin/git`、`gh`、`~/.local/share/orca-board-shims`）在隔离模式下必须跟随 `ORCA_HOME` 并纳入 `findOwnerCopyCollisions` 拦截。顺带指出默认编排表已合入主干（`b04b98a3`）。上述 3 条与过时措辞已全部改入本页。
- 第 3 轮复审（同一审查模型只核第 1、5、8 条）：结论「通过」，确认三处全部到位且未引入新问题、未放松任何防泄露检查。

## 拆单与排期（复审通过后实施）

严格控制文件边界并标注与在途 PR（#801 对应 #794，#792 对应 #785，#704）的先后关系：

1. **小单 0（ADR 定稿）**：合入 `docs/adr/0028-install-setup-upgrade-uninstall.md` 并在 `ADR 0019` 开头加指引注记（决定第 101 条已合入主干 `74d342c6`，可直接合）。
2. **小单 1a（Tailscale 探活保活与重启缓存）**：`tailscale-host-resolver` 明确下线与瞬时失败分离、状态目录 `0600` 缓存、`pending` 阶段回 503 可重试、10s 超时与 2s 宽限（无冲突，**可立即并行开工**）。
3. **小单 1b（SQLite 单事务迁移、分离原子备份与隔离守卫扩面）**：`sqlite-migrations.ts` 单事务迁移 + `migration-v*` 临时文件 `fsync`/`rename` 原子备份与保护 `upgrade-state.json`、`owner-copy.ts` 补齐 `ORCA_INSTALL_ROOT` / `current` / `~/.local/bin/orca` 拦截（无冲突，**可与 1a 并行开工**）。
4. **小单 1c（统一构建号 `buildId`）**：打包元数据与 `/health` 输出统一非敏感 `buildId` / `releaseVersion` / `releaseSeq`（与 #704 共用同一份字段；先对好契约，不改看板前后台唤醒代码）。
5. **小单 2（常驻服务地基修复）**：托管安装写未解析稳定路径 `current/bin/node`（不写 `ORCA_BOARD_DIST_DIR=current`）、macOS `user/<uid>` 回落写 `LimitLoadToSessionType=Background`（先隔离真机实测单实例）、彻底停服等旧 PID 退出、`restart` 复用 `settleInstalledTailscaleHost`（**可与 1a/1b 并行开工**）。
6. **小单 3（收据、`orca setup`、`--adopt` 与 `orca doctor`，闭环 #101）**：安装收据与外部包管理器检测、`orca setup`（含内置防泄露替身与受保护 `gitleaks` 安装、稳定路径、一次性明文 sudo 脚本、macOS 提示、Tailscale 引导）、`orca setup --adopt`、`orca doctor`（复用 #746 设备检查模块）。**排期：等 #801（#794）合入后再动 `config.ts`，避免抢文件。**
7. **小单 4（`orca upgrade`、`--from-checkout`、`--rollback` 与 `orca uninstall`，闭环 #102）**：正式版验签来源与 `--from-checkout` 本机检出打包来源物理分离、停服前四项预检、互斥锁与 `upgrade-state.json` 残局恢复、`upgrade-before-*` 分离备份、三项生效核对 + Tailscale 非阻塞复查、先停服再自动退回、手动 `--rollback`（支持退回 `--adopt` 原服务）、`orca uninstall` 按端口精准撤回与任何参数绝不碰防泄露替身及私人词文件。**排期：等 #801（更新 `RELEASE_REPOSITORY`）与小单 1b/1c/2 合入后收口。**
8. **小单 5（`install.sh`、打包内置替身/默认表与双语指南，`check-adjustment` 单）**：`tools/release/install/install.sh`（POSIX sh、隔离守卫、先 `tar -tvf` 扫描再解包、首次指纹核对与重装验签防降级）、`tools/release/packaging/` 内置防泄露替身快照与 `orchestration-tables.toml`（已在主干 `b04b98a3`）校验、`README.md` / `README.zh-CN.md` / `docs/guide/` 双语安装升级指南。**排期：等 #801（改 README）合入后开工，并做隔离环境全链路集成测试。**

## 参考

- 工单 #101（外部调研与出处评论）、#102、#99（双平台 55 次 `SIGKILL` 与服务实测）、#100（四平台打包与 Ed25519 盖章）、#660（Tailscale App 查找）、#704（看板切回前台自动换新）、#746（跨设备工作组与编排默认表）、#761（服务重启 60 秒存活等待）、#783（编排跟踪单）
- 外部项目核查（2026-12-06 `#install-upgrade` 及 2026-12-18 复核）：
  - `herdrdev/herdr-core`（Apache-2.0）：家目录 `install.sh`、检测外部包管理器拒跑自升级
  - `astral-sh/uv` & `axodotdev/cargo-dist`（MIT / Apache-2.0）：`install-receipt.json` 收据机制与自升级包管理器保护
  - `rust-lang/rustup`（MIT / Apache-2.0）、`jdx/mise`（MIT）：同盘临时目录与原子 `rename` 切换
  - `tailscale/tailscale`（BSD-3-Clause）：`tailscale serve status --json` 与按端口 `--https=<port> off` 精准关闭
  - `systemd.service(5)` 与 Apple `launchd.plist(5)`（`LimitLoadToSessionType`）
