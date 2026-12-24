# 手工起 Claude Code 对话的账号额度采集、防泄露与看板展示

本页定下「手工起的 Claude Code 对话在看板对话页头显示账号额度」（工单 #972，照决定第 105 条类比原则「只显示程序自己报的，不猜」及决定第 8、65④、70、84、95 条）的完整方案，衔接 [ADR 0027](0027-quota-page-and-data-sources.md)（共享额度契约与 `GET /quota/agents/{agentId}`）与 [ADR 0028](0028-install-setup-upgrade-uninstall.md)（安装、升级、卸载与隔离守卫）。

## 背景与问题

看板对话页头「模型与用量」详情中的「账号额度」一栏，目前只认 `apps/server/src/service/quota-resolve-account.ts` 的两级归属：终端标签 `orca.account`（编排起角色时打上）或 `quota_command` 输出的 `runningInstances[].pid` 进程树匹配。`cswap` 目前不输出 `runningInstances`，因此手工启动的 Claude Code 对话（包括直接运行 `claude` 或经 `cswap run` 启动）既无 `orca.account` 也无 PID 归属；按 ADR 0027 与 #940「不猜全局当前账号」的原则，这类对话一直显示 `—`。

Claude Code 每次刷新自定义状态栏（`statusLine`）时，会将本对话最近一次 API 响应的真实账号额度经 `stdin` JSON 传给状态栏命令，包含 `session_id` 以及 `rate_limits.five_hour` / `rate_limits.seven_day`（各含 `used_percentage` 与 Unix epoch 秒 `resets_at`）。这份数据由 Claude Code 程序自身上报，属于「程序自己报的」，不额外调用远端 API、不触发上游限流，也无需识别多账号切换工具的槽位编号。

核心约束：
1. **绝不顶掉或弄空使用者原有状态栏**：Claude Code 仅允许配置一个 `statusLine` 命令；包装层必须保证原始 `stdin`、原命令的 `stdout`/`stderr`、退出码、环境变量（含 `COLUMNS`/`LINES`）以及 `settings.json` 中原有 `padding`/`refreshInterval`/`hideVimModeIndicator` 等字段一字不差地保留与透传；即使安装目录被删、版本回退、模块加载失败或状态文件丢失，包装脚本仍以内嵌原命令兜底，绝不让状态栏空白。
2. **只留额度白名单字段，硬拦截隐私泄露**：转存文件仅保留 `schemaVersion`、`sessionId`、`receivedAt`、`fiveHour`、`sevenDay`（以及仅含 `schemaVersion`、`pid`、`sessionId`、`updatedAt`、`procStartTicks` 五个字段的进程号索引）；`stdin` 中的工作目录、文件路径、模型名、费用、邮箱等一切其他字段在内存解析时即丢弃，绝不落盘、不进日志、不进接口。转存落盘前与接口返回前均执行邮箱和本机家目录路径拦截检查。绝不读取使用者原有状态栏脚本的缓存文件。
3. **如实标明来源、「截至」与过期**：未收到自报数据的手工对话写「查不到」加原因，不显示 `—`。仅在额度值真正变化时更新 `receivedAt`（防 `refreshInterval` 定时刷新制造假的「刚刚」）；记录年龄过期与单窗口跨过 `resets_at` 分开判断，看板按本地时钟实时更新，绝不把已重置的旧百分比当成当前用量，也不因一条窗口重置而漏报另一条窗口的高用量告警。
4. **生命周期与测试隔离对齐 ADR 0028**：安装、升级、卸载、诊断统一收口到 `orca setup` / `orca upgrade` / `orca uninstall` / `orca doctor`；卸载前安全恢复 `~/.claude/settings.json`；真实 `~/.claude/settings.json` 与 `~/.local/bin/orca-claude-statusline` 纳入 `owner-copy.ts` 隔离守卫，隔离测试绝不触碰本机真实 Claude Code 设置。

## 定了什么

### 1. 状态栏透明包装层（Wrapper / Tee）与生命周期

#### 1.1 文件位置、稳定路径、权限与兜底
复用 `@orca-board/host-runtime` 的 `resolveInstallPaths` 与 `resolveRuntimePaths`（ADR 0028）：
- **包装入口脚本**：`<binDir>/orca-claude-statusline`（正常模式 `~/.local/bin/orca-claude-statusline`；隔离模式 `<ORCA_HOME>/bin/orca-claude-statusline`），是一个小型 POSIX shell 脚本，权限固定为 **`0700`**（因其内嵌可能含本机路径或令牌的原状态栏命令，禁止同机其他账号读取）。
  - **稳定路径，禁止 `process.execPath`**：脚本内固定指向**未解析的** `<installRoot>/current/bin/node` 与 `<installRoot>/current/app/packages/host-runtime/src/claude-statusline/bridge.ts`（Node 26 直接去类型执行），绝不写入解开后的 `versions/<ver>/bin/node`，避免连升两次删旧版本目录后断裂。尚未完成托管安装（`<installRoot>/current` 不存在）时，`orca setup` 的状态栏步骤标为 `not_applicable` 并提示先完成标准安装或 `orca setup --adopt --from-checkout`，不另造一套易断的开发路径。
  - **统一 shell 规则与内嵌原命令兜底**：脚本开头固定定义同一套下游 shell 选择规则（依据 Claude Code 官方文档及 `claude-hud` 跨平台实践，小单 2a 真机核实确认与本机 Claude Code 一致，若实测不同则同步改此规则）：
    ```sh
    if [ -x /bin/bash ]; then
      ORCA_STATUSLINE_SHELL=/bin/bash
    else
      ORCA_STATUSLINE_SHELL=/bin/sh
    fi
    export ORCA_STATUSLINE_SHELL ORCA_CLAUDE_STATUSLINE_PREV_CMD ORCA_CLAUDE_STATUSLINE_STATE_DIR ORCA_CLAUDE_STATUSLINE_WRAPPER
    ```
    随后核对 `[ -x "$NODE_BIN" ] && [ -f "$BRIDGE_ENTRY" ]`；若任一缺失（例如 `orca upgrade --rollback` 退回旧版本，或使用者手动删掉 `~/.local/share/orca-board`），直接执行内嵌兜底：`exec "$ORCA_STATUSLINE_SHELL" -c '<原命令 POSIX 单引号转义>'`（原无状态栏命令则直接 `exit 0`）。
  - **原命令单一运行时来源 + `exec` 启动 Node**：正常分支将内嵌的原命令通过环境变量 `ORCA_CLAUDE_STATUSLINE_PREV_CMD`、对齐后的状态目录通过 `ORCA_CLAUDE_STATUSLINE_STATE_DIR`、包装自身路径通过 `ORCA_CLAUDE_STATUSLINE_WRAPPER`、以及上述 `ORCA_STATUSLINE_SHELL` 传给桥接脚本，并**必须使用 `exec "$NODE_BIN" "$BRIDGE_ENTRY"`** 替换自身进程（保证 `bridge.ts` 的 `process.ppid` 往上最多 2 层一定能命中真正的 Claude 进程，而非滞留在包装 `sh` 上）。原命令绝不放入 `argv`（防 `ps` 暴露令牌）；运行时完全不读状态文件，即使状态文件丢失，原有状态栏照常逐字节输出。
  - **状态目录对齐**：安装或刷新包装脚本时，状态目录取托管服务实际生效的 `ORCA_STATE_DIR`（复用 `setup-adopt` 解析出的 unit/plist 环境，缺省取 `resolveRuntimePaths().stateDir`）内嵌进脚本。`setup`/`upgrade`/`uninstall`/`doctor` 共用同一函数解析状态栏所用状态目录：优先从固定路径的包装脚本 `<binDir>/orca-claude-statusline` 解析内嵌的 `ORCA_CLAUDE_STATUSLINE_STATE_DIR`，读不到时再回落服务环境，最后回落 `resolveRuntimePaths().stateDir`。
- **包装状态元数据**：`<stateDir>/claude-statusline-state.json`（权限 `0600`），仅供 `setup`/`upgrade`/`uninstall`/`doctor` 管理生命周期与卸载还原：
  ```json
  {
    "schemaVersion": 1,
    "wrapperPath": "<binDir>/orca-claude-statusline",
    "managedCommand": "'<binDir>/orca-claude-statusline'",
    "settingsPath": "<claudeConfigDir>/settings.json",
    "resolvedSettingsPath": "<realpath of settings.json>",
    "stateDir": "<effective stateDir>",
    "previousStatusLine": {
      "type": "command",
      "command": "...",
      "padding": 2
    }
  }
  ```
  安装前无 `statusLine` 时 `previousStatusLine` 为 `null`。**规定 `orca doctor`（含 `--json`）、`orca setup` 与所有日志绝不输出 `previousStatusLine.command` 或本机绝对路径**，只报告受管状态。
- **Claude 配置目录解析与隔离守卫**：
  - 正常模式默认只认 `<effectiveHome>/.claude`，**不读取继承来的 `CLAUDE_CONFIG_DIR`**（避免在 `cswap run` 等设置了临时账号目录的终端里运行 `orca setup` 时改错目标）；如需指定其他目录，必须显式传 `--claude-config-dir <dir>`。
  - 隔离模式（设置了 `ORCA_HOME` 或 `ORCA_ISOLATED_RUN=1`）默认使用 `<ORCA_HOME>/claude`，同样忽略继承来的 `CLAUDE_CONFIG_DIR`。
  - 任何对 Claude `settings.json` 或包装脚本的写入前，一律对解析符号链接后的真实路径（`canonicalizePath`）调用 `assertNotOwnerCopyInIsolatedRun`；`owner-copy.ts` 的 `exactFiles` 补齐 `<sysHome>/.claude/settings.json` 与 `<sysHome>/.local/bin/orca-claude-statusline`，`apps/cli/src/testing/setup-and-doctor.integration.test.ts` 的 `ownerStamp` 同步覆盖这两个文件。

#### 1.2 安装、幂等、升级与卸载恢复
- **安全改写 `settings.json` 的统一规矩**：
  1. 不做 `settings.json` 整份备份文件（`env` 段常含 API key，多一份副本多一处泄露面；且软链到 dotfiles 仓库时同目录备份会被误提交）。原状态栏配置仅存于权限 `0600` 的 `<stateDir>/claude-statusline-state.json`。
  2. 文件不存在时视为 `{}`；若文件存在但 JSON 损坏或顶层不是纯对象，**直接中止并报 `warn`，绝不覆盖**。
  3. 兼容 dotfiles 符号链接与只读目标：先以 `realpathSync` 解析真实目标文件；若目标只读（如指向 `/nix/store`），跳过并报 `warn`。
  4. 保留原格式与防并发丢改动：检测并沿用原文件缩进风格与末尾换行；读取时记录内容 SHA-256 哈希，写同目录临时文件（继承原权限，新建用 `0600`）前再次比对当前文件哈希，发现外部并发改动（如 Claude Code 自身的 `/config` 写入）则重新读改重试（最多 3 次），仍冲突则报 `warn` 放弃，绝不静默覆盖并发改动。
- **安装与幂等（`orca setup`）**：
  - 新增 `claude_statusline` 步骤（支持 `--skip-claude-statusline` 与 `--claude-config-dir <dir>`）。本机未检测到 `claude` 命令且 Claude 配置目录不存在，或尚未完成托管安装（无 `<installRoot>/current`）时标 `not_applicable`。
  - 交互模式下，修改 `settings.json` 前先向交办人列出将改动的字段（仅 `statusLine.command`）并请求确认；`--non-interactive` 模式下默认执行安装（传入 `--skip-claude-statusline` 则跳过）。
  - 托管命令路径一律按 POSIX 单引号安全转义（兼容含空格或单引号的 `binDir`）。
  - 若现有 `statusLine` 存在但 `type !== "command"` 或 `command` 非非空字符串，跳过并报 `warn`。
  - 若 `settings.json` 尚未指向 orca 包装命令：保存原完整 `statusLine` 对象到 `previousStatusLine`，并在 `settings.json` 中保留原对象除 `command` 外的全部字段（`padding`、`refreshInterval`、`hideVimModeIndicator` 等），仅设置 `type: "command"` 与 `command: managedCommand`。
  - 若 `settings.json` 已指向 orca 包装命令：
    - 若状态文件存在 → 幂等刷新包装脚本（权限 `0700`，更新内嵌兜底与状态目录），**绝不覆写 `previousStatusLine`**；
    - 若状态文件丢失 → 报 `warn` 且**绝不把包装命令当成 `previousStatusLine` 写入**，`orca doctor` 提示手动恢复方法。
- **升级（`orca upgrade`）**：
  - **仅在已受管（状态文件存在且 `settings.json` 仍指向 orca 包装命令）时刷新**，绝不借升级首次修改未受管的 `settings.json`。
  - 刷新由切换 `current` 符号链接后的**新版本 `bin/orca`** 执行（确保使用新版脚本模板）。
  - 清理旧 `versions/<old>` 目录前，与防泄露替身一致，核对 `<binDir>/orca-claude-statusline` 未直接引用待删版本目录。
- **卸载恢复（`orca uninstall`）**：
  - **无论是否带 `--purge`**，都在**删除服务文件、包装脚本与 `current/` 之前**先执行状态栏恢复（通过统一函数先定位实际 `stateDir`）：
    - 读取 `claude-statusline-state.json`，按 `resolvedSettingsPath`（缺失时按 `settingsPath`）检查目标 `settings.json` 当前 `statusLine.command` 是否仍匹配 `managedCommand`（或指向同一 `wrapperPath`）：
      - **仍匹配且还原成功**：若 `previousStatusLine === null`，从 `settings.json` 删除 `statusLine` 键；若为对象，原样写回（保留原缩进/换行、symlink 与权限，过并发哈希核对）；随后删除包装脚本 `<binDir>/orca-claude-statusline`、`claude-statusline-state.json` 及转存目录 `<stateDir>/claude-session-quota/`；
      - **不再匹配**（使用者后来手动换成了别的状态栏命令）：**绝不覆盖新配置**，输出一条非阻断警告，再删除包装脚本、状态文件与转存目录；
      - **还原失败**（例如状态文件丢失，或 `settings.json` 仍指向包装命令却因权限/并发冲突未能还原）：**保留包装脚本 `<binDir>/orca-claude-statusline` 不删**（保住内嵌原命令兜底，防止状态栏变空），报 `warn` 并给出手动恢复方法。
- **诊断（`orca doctor`）**：
  - 核对：包装脚本存在、可执行且权限为 `0700`（权限过宽报 `warn`），所指 `<installRoot>/current/bin/node` 与 `bridge.ts` 存在，包装脚本内嵌的状态目录与服务端实际状态目录一致，状态文件完整且 `settings.json` 仍受管。输出绝不含 `previousStatusLine.command` 或本机绝对路径。

#### 1.3 运行时行为：并行转发、信号组透传、防崩与防递归
桥接入口 `packages/host-runtime/src/claude-statusline/bridge.ts` 在 `tools/release/packaging/staged-tree.ts` 的 `validateStagedAppTree` 中登记为必需打包文件。
- **防崩与极速冷启动**：顶层**只静态导入 `node:` 内置模块**，绝不导入 `@orca-board/contract` 或 `@orca-board/host-runtime` 总入口；零 `zod` 依赖的契约叶子子路径（`@orca-board/contract/session-quota-leaf`）放在 `try` 块中动态导入——若因版本异常导入失败，仅跳过转存，照常把原始 `stdin` 逐字节透传给下游原命令。实测加载模块清单绝不含 `zod` 或 `@orpc`，并设冷启动耗时上限测试。

每次被 Claude Code 调用时按单一路径执行：
1. **读取内嵌环境与防递归双保险**：从环境变量读取 `ORCA_CLAUDE_STATUSLINE_PREV_CMD`、`ORCA_CLAUDE_STATUSLINE_STATE_DIR`、`ORCA_CLAUDE_STATUSLINE_WRAPPER`、`ORCA_STATUSLINE_SHELL`；起下游前构造子进程环境，**删除上述内部变量**并追加 `ORCA_CLAUDE_STATUSLINE_ACTIVE=1`。若当前环境变量已带 `ORCA_CLAUDE_STATUSLINE_ACTIVE=1`，或去除外层引号后的下游命令指向包装脚本自身（含规范化路径比对），跳过下游执行、直接退出 `0`。
2. **立即启动下游并并行转存**（不把写盘压在状态栏关键路径上）：
   - 若 `prevCmd` 非空：立即以独立进程组（`detached: true`）用 `shellBin`（来自 `ORCA_STATUSLINE_SHELL`，缺省 `/bin/bash` 可执行用之否则 `/bin/sh`）执行 `-c <prevCmd>`（不加 `-l`/`-i`，不改 `cwd`，完整继承其余 `process.env` 含 `COLUMNS`/`LINES`/`TERM`）。
   - 流式读取自身 `stdin` 原始字节块：每一块**立刻原样写入**下游 `child.stdin`（零字节修改），同时仅将前 4 MiB 累积到内存缓冲用于解析（超过 4 MiB 则停止累积缓冲并跳过解析，流式转发继续完整送达下游）。
   - **断管防护（双向）**：
     - 对下游 `child.stdin` 监听 `error`：遇 `EPIPE` 或 `ERR_STREAM_DESTROYED`（如原命令不读 `stdin` 直接 `echo` 后退出）静默忽略并停止继续向其写入，本地缓冲照常解析；
     - 对自身 `process.stdout` 监听 `error`：遇 `EPIPE` 静默终止下游进程组并以 `0` 退出。
   - 下游 `stdout` 与 `stderr` 原样按字节透传（保留 ANSI 颜色、OSC 8 超链接与尾随换行）。
   - **信号转发与超时兜底**：注册 `SIGTERM`、`SIGINT`、`SIGHUP` 处理器，收到信号时立即向 `-child.pid` 整个进程组转发同一信号，并设 1 秒等待上限，超时未退则向 `-child.pid` 发 `SIGKILL`，最后按 `128 + os.constants.signals[sig]` 退出（注：`SIGKILL` 无法被进程捕获转发，此为 POSIX 平台限制；此时下游的 `stdin`/`stdout` 管道随之关闭并在读/写时自然退出；小单 3 真机核实时顺带确认 Claude 取消旧脚本发出的信号方式）。
   - 若原无状态栏命令（`prevCmd` 为空）：不向 `stdout`/`stderr` 输出任何字节，仅读取 `stdin` 并执行静默转存后 `exit 0`（真机验证阶段确认输出为空时不增加多余空行）。
3. **静默解析与写盘**（与下游执行并行，待下游退出且本次轻写盘完成后退出）：
   - 任何 JSON 解析失败、字段缺失、防泄露拒写或文件系统错误均在内部吞掉，**绝不向 `stdout`/`stderr` 打印任何内容，绝不改变下游退出码**。
   - 最终退出码严格等于下游退出码（若下游被信号终止，则换算为 `128 + os.constants.signals[signal]`）。

### 2. 转存格式、PID 索引、`refreshInterval` 防假刷新与防泄露硬检查

#### 2.1 两类极简白名单文件
全部放在 `<stateDir>/claude-session-quota/`（目录 `0700`，文件 `0600`，同目录临时文件 `.<name>.<pid>.<rand>.tmp` 写入后原子 `rename`）：
1. **按 `sessionId` 存额度**：`<stateDir>/claude-session-quota/<sessionId>.json`
   ```json
   {
     "schemaVersion": 1,
     "sessionId": "0195c8b4-...",
     "receivedAt": "2026-12-20T10:00:00.000Z",
     "fiveHour": { "status": "measured", "usedPct": 23.5, "resetsAt": "2026-12-20T15:00:00.000Z" },
     "sevenDay": { "status": "measured", "usedPct": 41.2, "resetsAt": "2026-12-25T00:00:00.000Z" }
   }
   ```
   - `sessionId` 校验直接复用 `packages/contract` 既有的 `SAFE_OPAQUE_ID_PATTERN` 且不含 `..`（首字符必为字母或数字，彻底杜绝路径穿越，也不会与 `.` 开头的临时文件混淆）；
   - `usedPct`：仅接受有限数，夹紧到 `[0, 100]`；
   - `resetsAt`：仅接受合理范围内的正有限 Unix 秒（`1_577_836_800` 至 `4_102_444_800`，防毫秒误当秒生成远未来非法时间戳），转为 ISO 8601 UTC 字符串，缺失或超范围则为 `null`；
   - 单条窗口存在、另一条缺失时，缺失那条记 `{ "status": "not_reported" }`；若 `rate_limits` 缺失或两条窗口均无效，跳过写入且绝不覆盖已有记录。
   - **`refreshInterval` 与 `/clear` 防假刷新规则**：写盘前先读该 `sessionId` 已有文件；若新快照的 `fiveHour` 与 `sevenDay`（`status`、`usedPct`、`resetsAt`）与已存记录完全相同，**跳过写盘、保留原有 `receivedAt`**。若该 `sessionId` 尚无文件，但同进程 `by-pid/<claudePid>.json` 指向的旧 `sessionId` 已有记录且双窗口值完全相同（例如 `/clear` 切换新对话后首轮前状态栏带出上一次快照），新文件沿用旧记录的 `receivedAt`。仅当数值或重置时间真正发生变化（或确为全新有效额度）时，才写入当前时间作为 `receivedAt`。（权衡：轻度使用下 15 分钟内百分比未变时可能偏保守标为过期，代价可接受。）
2. **按 Claude 进程号建索引**：`<stateDir>/claude-session-quota/by-pid/<claudePid>.json`（严格 5 字段白名单）
   ```json
   {
     "schemaVersion": 1,
     "pid": 42310,
     "sessionId": "0195c8b4-...",
     "updatedAt": "2026-12-20T10:00:00.000Z",
     "procStartTicks": 12345678
   }
   ```
   - `procStartTicks` 类型为 `number | null`（Linux 从 `/proc/<claudePid>/stat` 第 22 列读取，其余平台如 macOS 为 `null`）。
   - `claudePid` 获取（依托 1.1 中包装脚本 `exec` 启动 Node）：桥接脚本从 `process.ppid` 沿进程树向上最多追 2 层，跳过 shell（`sh`/`bash`/`zsh`/`dash`；macOS `ps -o comm=` 常返回完整路径或带登录前缀如 `-zsh`，比对前先取 basename 并去掉前导 `-`），取第一个非 shell 祖先进程号（找不到则退回 `process.ppid`）。Linux 读 `/proc/<pid>/stat` 获取 `ppid` 与 `comm`；macOS 用 `ps -o ppid=,comm= -p <pid>` 获取，其耗时纳入冷启动上限测试。
   - 即使额度数值未变跳过了额度文件重写，只要 `by-pid/<claudePid>.json` 缺失或指向旧 `sessionId`，仍更新该索引文件。
   - 懒清理：写入时以约 `1/32` 的随机概率触发轻量清理，删除 `claude-session-quota/` 与 `by-pid/` 下 `mtime` 超过 7 天的旧 `.json` 以及超过 1 小时的孤立 `.tmp` 文件（单次上限 50 个）。

#### 2.2 零 `zod` 依赖子路径导出与单一防泄露核心
在 `packages/contract/package.json` 新增不依赖 `zod` / `@orpc` 的子路径导出 `"./session-quota-leaf": "./src/quota/session-quota-record.ts"`，将 `packages/contract/src/shared/session-identifiers.ts` 中的 `SAFE_OPAQUE_ID_PATTERN`、`hasUnscrubbedHomePath` 挪入新建的无 `zod` 依赖纯函数文件（再由 `session-identifiers.ts` 反向引入），连同 `packages/contract/src/quota/quota-email-scrub.ts` 中的 `containsEmailLikeText` 供 `session-quota-record.ts` 与既有 Zod schema 共用（杜绝重复代码，过 `check:dup`）。叶子模块导出：
- `isValidSessionQuotaId(id)`（复用 `SAFE_OPAQUE_ID_PATTERN` + 无 `..`）；
- `parseSessionQuotaFromStatusLineJson(rawJson, nowIso)`（纯白名单提取）；
- `findQuotaLeakViolations(serializedText, extraHomeDirs?)`（统一检查 `containsEmailLikeText` + `hasUnscrubbedHomePath` + 显式传入的家目录前缀）；
- `isQuotaWindowReset(window, nowMs)`（窗口级重置判定单一来源）。
- **两道门禁**：
  1. 转存模块写入任何 `.json`（含 `by-pid/`）前对序列化文本跑 `findQuotaLeakViolations`，命中即拒绝落盘并返回错误（供小单 1/2a 单元测试与埋错测试直接断言失败；桥接脚本吞掉不伤状态栏）；
  2. 后台 `scrubEmailFromAgentQuotaOutput` 同步覆盖新字段与家目录路径检测，接口测试验证出现邮箱或家目录路径即失败。

### 3. 契约扩展、后台归属与窗口级过期判定

#### 3.1 契约扩展（`packages/contract/src/quota/`，同步重生成 `openapi.json`）
- 新增来源枚举：`AGENT_QUOTA_SOURCES = ["account_pool", "session_self_reported"] as const`、`AgentQuotaSourceSchema`。
- `GetAgentQuotaOutputSchema` 新增两个可选字段（保持对既有测试夹具渐进兼容，同时本单内所有服务端返回路径均显式赋值）：
  - `source: AgentQuotaSourceSchema.nullable().optional()`（缺省按 `"account_pool"` 语义处理）；
  - `staleAt: IsoTimestampSchema.nullable().optional()`（当 `source === "session_self_reported"` 时为 `receivedAt + staleAfterSeconds` 的 ISO 时刻，供看板基于本地时钟实时重算过期；其他来源为 `null`）。
- 同步更新 `scrubEmailFromAgentQuotaOutput` 的重建字段清单与 `KNOWN_AGENT_QUOTA_OUTPUT_KEYS`，确保 `source` 与 `staleAt` 不被误判为未知字段或被清洗丢失。

#### 3.2 后台归属优先级与性能（`apps/server/src/service/quota-agent.ts`）
对本机 `claude_code` 终端执行三级归属（绝不从全局 `active` 猜测）：
1. **第 1 级（编排起的角色，带 `orca.account` 标签）**：照工单 #972「编排起的、打了 `orca.account` 标签的照旧走原来的路」，只走 `QuotaService` 账号池（返回 `source: "account_pool"`、`staleAt: null`；整组不可用时照旧返回 `unavailable`，不退回自报）。
2. **第 2 级（账号池进程树 `runningInstances`）**：与第 3 级共用同一份 `listLocalProcesses()` 进程列表，避免重复扫描进程树；对未打 `orca.account` 的本机 `claude_code` 终端，账号池查询与第 3 级自报读取并行执行，避免 `cswap` 慢或超时拖住页头。若 `QuotaService` 对 `claude_code` 正常且命中 `runningInstances`，照旧返回 `source: "account_pool"`。
3. **第 3 级（手工起 Claude Code 对话自报）**：当上述两级未命中时（**无论 `QuotaService` 是未配置、超时、限流还是找不到账号，任何原因均走第 3 级**）：
   - `AgentQuotaRuntimeView.terminal` 扩展 `Pick` 加入 `created_ms`，按以下顺序解析 `sessionId`（不扫描 `projects/*` 找 jsonl）：
     1. 查 `by-pid/<descendantPid>.json`（遍历本终端后代进程号，校验索引 `updatedAt >= terminal.created_ms - 5_000` 且当 Linux `procStartTicks` 与进程树 `startTimeTicks` 均非空时必须相等；多后代同时命中时优先非 shell 进程并取 `updatedAt` 最新者。注：macOS 上 `process-tree.ts` 的 `startTimeTicks` 恒为 `null`，此时依靠 `updatedAt >= terminal.created_ms - 5_000` 与 7 天懒清理防范 PID 复用）；
     2. 回落查 `conversationService` 已定位并持久化的当前对话 `sessionId`（保证与看板正在展示的对话一致，也兼容终端已结束留看的情况）。
   - 读取 `<stateDir>/claude-session-quota/<sessionId>.json`，经白名单与防泄露校验：
     - **命中合法记录**：返回 `status: "matched"`、`source: "session_self_reported"`、`accountId: null`、`slotNumber: null`、`shortName: null`、`poolKey: null`、`fiveHour`、`sevenDay`、`dataUpdatedAt: record.receivedAt`、`stale`、`staleAt`、`hasHighUsage`；
     - **未命中记录**：返回 `status: "unavailable"`、`source: null`、`staleAt: null`，必须带原因。从上往下取第一个成立的：
       1. 额度命令失败：用它的原因（没配额度命令的 `not_configured` 不算失败，排在第 3）；
       2. 自报文件或进程号索引有、但是用不了：`session_quota_blocked`（被防泄露检查拦下）、`session_quota_invalid`（太大、内容坏了、跟会话或进程对不上）、`session_quota_unreadable`（没权限或不是普通文件），几份都有问题时按这个顺序取；
       3. 没配额度命令：`not_configured`；
       4. 认出了账号、结果里没有它：`account_not_listed`；
       5. 其余：`session_quota_missing`。
     - 索引时间早于这个终端、启动时刻对不上的，是别的进程留下的旧文件，跳过，算没有。
     - 自报文件用不了时后台记一条警告，只写原因的词；同一段对话同一个原因只记一次。
- 带标签的 Claude Code、`agy`、`codex` 查不到时同样返回 `unavailable` 加原因，先后是：额度命令失败的原因（含 `not_configured`）、`account_not_listed`、认不出账号（带了标签的 `account_label_unmapped`，没带的 `account_not_identified`）。带标签的查不到也不退回自报。
- 远端电脑上的 AI 后台不去查，返回 `unavailable` 加 `remote_quota_not_queried`。`provider` 是 `other` 的本来就没有账号额度，不管在哪台电脑都返回 `not_reported`，不带原因。

#### 3.3 记录级年龄过期 vs 窗口级重置过期
- 在 `apps/server/src/adapters/config-schema.ts` 的 `QUOTA_CONFIG_DEFAULTS` 新增 `session_self_reported_stale_seconds: 900`（默认 15 分钟，允许范围 `60..86400`，不另开第二来源）。
- 两种过期清晰分离，前后端共用 `isQuotaWindowReset(window, nowMs)`：
  1. **记录级年龄过期**：`staleAt = new Date(Date.parse(record.receivedAt) + staleAfterSeconds * 1000).toISOString()`，`ageStale = nowMs > Date.parse(staleAt)` → 写入响应的 `stale`。
  2. **窗口级重置过期**：单个 `measured` 窗口若 `resetsAt !== null && Date.parse(resetsAt) <= nowMs`，该窗口已重置（旧百分比已知失效）。
  3. **高用量红点（`hasHighUsage`）**：
     - 若 `ageStale === true`：整条记录已陈旧，`hasHighUsage = false`；
     - 若 `ageStale === false`：仅对**尚未重置**的 `measured` 窗口判断 `classifyQuotaUsageLevel(w) !== "normal"`（`>= 80%`），任一满足则 `hasHighUsage = true`。（例如：5 小时窗口已过 `resetsAt`、但 7 天窗口仍在 85% 且记录 5 分钟前收到 → 5 小时窗口标「已重置 · 待刷新」，7 天窗口照常亮红点，绝不漏报。）

### 4. 看板展示、实时时钟与移动端要求（遵守 `docs/ui-copy.md`，中英双语）

在 `apps/board/src/conversation/header/ContextUsageDetails.tsx`、`context-usage-format.ts` 与 `apps/board/src/conversation/session/use-agent-quota.ts`：
- **本地时钟实时重算**：看板用 `referenceNowMs` 对 `quota.staleAt` 与各窗口的 `resetsAt` 本地重算 `isStale`、`isWindowReset` 与 `effectiveHasHighUsage`，页面停留超过 `staleAt` 后无需整页刷新即自动切换为「已过期」且消去红点。
- **按需刷新**：当 `source === "session_self_reported"`、`status === "unavailable"`（不管 `source` 是什么）或上次没取到时，除现有切回前台刷新外，在**打开「模型与用量」详情**与**收到该对话新的遥测更新**时去抖重新拉取一次 `quota.forAgent`。
- **展示样式与双语词条**（遵守 `docs/ui-copy.md`：中英空格、只写事实、不用禁用词）：
  - `source === "account_pool"`（或缺省）：保持原有账号标签与双窗口展示不变；
  - `source === "session_self_reported"`：
    - 右侧来源徽标：`对话自报` / `Self-reported`；
    - 副行「截至」时间：
      - 未过期：`截至刚刚` / `截至 {minutes} 分钟前` / `截至 {hours} 小时前` / `截至 {days} 天前`（英文：`As of just now` / `As of {minutes}m ago` / `As of {hours}h ago` / `As of {days}d ago`）；
      - 已过期：`已过期 · 截至 …` / `Expired · As of …`，警示次要样式；下方仍展示未重置窗口的旧百分比与重置时间，但传弱化参数给 `DetailQuotaWindowRow`（关闭高用量红色强调）；
    - 单个窗口已过 `resetsAt`（`isQuotaWindowReset` 为真）：不显示失效旧百分比和进度条，显示 `已重置 · 待刷新` / `Reset · awaiting refresh`；
  - `status === "unavailable"`：写「查不到 · 原因」，每个原因一句话，认出了账号的同时显示账号标签；
  - `status === "not_reported"`：写「不报账号额度」；
  - 页面自己的两种，不进契约：还没拿到结果写「正在读取额度…」；取失败、手上又没有旧结果，写「查不到」加原因（连不上看板后台、看板后台返回错误），有旧结果的照旧显示旧的；
  - `—` 只留给查到了账号、工具没报的那个窗口。
- **iPhone 触屏核对**（对照 `iphone-pitfalls.md`）：375px 视口用 `hasTouch` + `.tap()` 打开详情，核对「账号额度」「对话自报」「截至/已过期」与双窗口行不横向溢出、不互相遮挡；无输入框改动，不涉及 16px 放大与软键盘问题。

## 考虑过的做法

### 1. 如何拿到手工起 Claude Code 对话的状态栏额度

- **做法 A：读取使用者原有状态栏脚本的缓存文件，或直接替换使用者状态栏**
  - 不选：读取私有缓存强耦合于第三方脚本且含账号邮箱（踩隐私红线）；直接替换会破坏使用者自己的终端状态栏。
- **做法 B：只在 `orca run claude` 启动时经 `--settings` 单次注入 `statusLine`**
  - 不选：覆盖不到终端里手工启动的 `claude` 或 `cswap run` 对话。
- **做法 C：`statusLine` 透明包装层（Wrapper / Tee）+ 兜底原命令 + `setup`/`upgrade`/`uninstall` 管理生命周期（选这个）**
  - 好处：覆盖所有手工启动的 Claude Code 对话，字节级透传保持原有状态栏完全一致，安装目录丢失或状态文件丢失也能兜底不空白，卸载安全还原。

### 2. 后台如何把终端与 `session_id` 对上（含 `cswap run` 多账号目录场景）

- **做法 A：只靠现有 `sessionLocator` 读取 `~/.claude/sessions/<pid>.json`**
  - 不选：实测 `cswap run` 会把 `CLAUDE_CONFIG_DIR` 指到独立账号目录，Claude 把 `<pid>.json` 写在该目录下而不在 `~/.claude/sessions/`，后台永远找不到 `sessionId`，页面一直显示 `—`。
- **做法 B：给 `sessionLocator` 新增可配置的额外 Claude 目录列表（如通配 `cswap` 目录）**
  - 不选：强绑定特定第三方工具的内部目录布局，其他自定义 `CLAUDE_CONFIG_DIR` 仍要手工配。
- **做法 C：桥接脚本同步写轻量 `by-pid/<claudePid>.json` 索引（带时间与进程启动校验）+ 回落对话服务当前 `sessionId`（选这个）**
  - 好处：与 `cswap` 目录结构解耦，直接启动 `claude`、`cswap run` 与任意自定义 `CLAUDE_CONFIG_DIR` 全部开箱即用，且复用第 2 级进程树扫描，不扫 `projects/*`。

### 3. 如何避免 `refreshInterval` 把「截至」刷成假的「刚刚」

- **做法 A：每次状态栏脚本被调用都把 `receivedAt` 写成当前时间**
  - 不选：使用者配置 `refreshInterval` 后，闲置对话按秒重复送来同一份旧 `rate_limits`，页面永远显示「截至刚刚」、永远不算过期。
- **做法 B：后台取对话文件最后一条 assistant 消息时间与 `receivedAt` 的较早值**
  - 不选：要额外读对话文件，且对话在 `resets_at` 到达但无新回复时刷新语义更复杂。
- **做法 C：仅当 `fiveHour` 或 `sevenDay` 的数值/重置时间变化（或首次写入）时更新文件与 `receivedAt`（`/clear` 换新 `sessionId` 但值未变时沿用旧 `receivedAt`）（选这个）**
  - 好处：实现极简、减少闲置磁盘写入，彻底防止 `refreshInterval` 伪造新鲜度；轻度使用 15 分钟内百分比未变时偏保守标过期，代价可接受。

### 4. 包装层的数据落盘方式与运行载体

- **数据落盘**：对比「直写 SQLite / 调后台 HTTP」与「按 `session_id` 原子写 `<stateDir>/claude-session-quota/`」，选后者：零锁争用、无需凭证、不依赖后台在线、天然受 `ORCA_HOME` 隔离。
- **运行载体**：对比「纯 Bash + `jq`」「调用完整 `orca` CLI」与「权限 `0700` 薄 POSIX 脚本（含原命令兜底并 `exec` Node）+ 随包 Node 26 跑仅静态导入 `node:` 且动态导入零 `zod` 叶子子路径的 `bridge.ts`」，选后者：零外部依赖、冷启动极快、逻辑全在 TypeScript 可测，升级切 `current` 不断裂。

### 5. 过期判定与红点策略

- **做法 A：3 分钟过期，或任一窗口跨过 `resets_at` 即令整条记录过期并灭掉红点**
  - 不选：3 分钟对正常思考停顿过短；5 小时窗口重置时灭掉 7 天 85% 的红点属于漏报，且继续展示已知重置的 100% 旧数会误导判断。
- **做法 B：记录级年龄过期（默认 15 分钟，可配置，照样显示旧数并标「已过期」）与窗口级重置过期（该窗口显「已重置 · 待刷新」且不参评红点）分离，前后端按 `staleAt` / `resetsAt` 实时判定（选这个）**
  - 好处：既不漏报未重置窗口的高用量告警，也不误报已重置窗口的旧数，且页面停留超时可实时切换状态。

### 6. 额度的「没查到」原因和找对话的「没查到」原因怎么并

额度和找对话（#1193）各有一套固定的原因短词。后面上下文用量、项目、状态也要写「没查到」的原因（照决定第 129 条），先定怎么放。

- **做法 A：两套各留各的，新数据再各加一套**
  - 不选：每加一样数据就多一套词和一套文字，同一个原因会有几种写法。
- **做法 B：全部换成新名字，重编一套**
  - 不选：已经存下的数据和正在用的导出名都要跟着改，换来的只是名字整齐。
- **做法 C：并成一个大集合，哪样数据都能用**
  - 不选：写错了查不出来，例如额度带出「对话文件已不存在」也能通过解析。
- **做法 D：一张总表，由各样数据自己的小集合拼成，每样数据只收自己的小集合（选这个）**
  - 总表和小集合都在 `packages/contract/src/shared/unknown-reasons.ts`。额度的 10 个、找对话的 8 个，词和导出名都不变；上下文用量的集合是对话那一套加上自己的两个。
  - 好处：同一个原因只有一个词；用错集合解析失败；每个词对应哪句话写成一张漏一个就过不了类型检查的表。
  - 参考：Kubernetes 的 [Condition](https://kubernetes.io/docs/reference/kubernetes-api/definitions/condition-v1-meta/)（Apache-2.0）把「不知道」单列成一种状态，原因是固定写法的短词；[Grafana 告警](https://grafana.com/docs/grafana/v13.3/alerting/fundamentals/alert-rule-evaluation/nodata-and-error-states.md)（AGPL-3.0）把没数据和查询失败分成两种。只参考做法，没有用代码。

## 拆单规划（单一版本，2a 与 2b 严格零文件冲突）

1. **小单 0（ADR 0029 定稿）**
   - 文件：`docs/adr/0029-claude-statusline-session-quota.md`。
2. **小单 1（契约零 `zod` 叶子 + 防泄露单一来源 + 隔离守卫补齐，`check-adjustment`）**
   - 文件：`packages/contract/package.json`（新增 `./session-quota-leaf` 子路径导出）、`packages/contract/src/index.ts`（补导出新叶子纯函数与类型）、`packages/contract/src/shared/`（新建零 `zod` 依赖的 ID 与家目录路径检测叶子并由 `session-identifiers.ts` 反向引入）、`packages/contract/src/quota/`（零 `zod` 依赖 `session-quota-record.ts`、`findQuotaLeakViolations`、`isQuotaWindowReset`、`GetAgentQuotaOutputSchema` 新增 `source`/`staleAt`、`scrubEmailFromAgentQuotaOutput` 与 `KNOWN_AGENT_QUOTA_OUTPUT_KEYS` 更新、`openapi.json` 重生成）、`apps/server/src/service/quota-agent.ts`（既有返回路径显式补 `source`/`staleAt`）、`packages/host-runtime/src/paths/`（转存目录/状态文件/包装脚本路径常量、`owner-copy.ts` 补齐 `<sysHome>/.claude/settings.json` 与 `<sysHome>/.local/bin/orca-claude-statusline`）、`packages/host-runtime/src/index.ts`（补导出新增路径常量）。
   - 核心测试：叶子模块零 `zod`/`@orpc` 依赖断言、白名单解析与防泄露单测（含埋错断言：去掉白名单或去掉检查必红）。
3. **小单 2a（状态栏透明包装层、桥接脚本、`setup`/`upgrade`/`uninstall`/`doctor` 与打包，`check-adjustment`，与 2b 并行）**
   - 文件：`packages/host-runtime/src/claude-statusline/`（安装/幂等/并发哈希/卸载恢复/统一 `stateDir` 解析/桥接 `bridge.ts`）、`packages/host-runtime/src/index.ts`、`apps/cli/src/release/`（接入 `setup`/`upgrade`/`uninstall`/`doctor`、旧版本删前引用核对）、`apps/cli/src/shared/release-i18n-keys.ts`、`apps/cli/src/testing/setup-and-doctor.integration.test.ts`（`ownerStamp` 补齐）、`packages/i18n/{zh-CN,en}/cli.ts`、`tools/release/packaging/staged-tree.ts`（登记 `bridge.ts` 为必需文件）。
   - 核心测试：字节级透传对比（含 `~`/管道/单双引号/bash `[[ ]]`/相对路径/多行/ANSI/OSC 8/非 0 退出/不读 `stdin` 且近 4 MiB 输入/SIGTERM 无孤儿）、删掉状态文件与安装目录丢失后输出与原命令逐字节一致、自定义 `ORCA_STATE_DIR` 卸载还原、人工改写不覆盖、还原失败保留包装脚本（若能按默认路径确认 `settings.json` 已不指向包装命令则可安全删除）、模块加载不含 `zod`/`@orpc` 与冷启动耗时上限、**埋错 #1（去掉白名单让邮箱/家目录落盘必红）**、以及 `pnpm run verify:real --clean`。
4. **小单 2b（后台第 3 级自报读取 + 看板页头展示/双语/实时过期与移动端 E2E，与 2a 并行）**
   - 文件：`apps/server/src/adapters/config-schema.ts`（`QUOTA_CONFIG_DEFAULTS.session_self_reported_stale_seconds = 900`）、`apps/server/src/service/quota-session-store.ts`（读自报文件与 `by-pid` 索引、防 PID 复用）、`apps/server/src/service/quota-agent.ts`（`AgentQuotaRuntimeView.terminal` 补 `created_ms`、第 3 级归属、并行读取、窗口级重置与记录级年龄过期）、`apps/server/src/api/orpc-router.ts`、`apps/server/src/index.ts`（接 `conversationService` 与 `stateDir`）、`apps/server/src/conversation-header-test-fixture.ts`（同步 `created_ms`）、`packages/i18n/{zh-CN,en}/{quota,conversation}.ts`（不碰 `cli.ts`）、`apps/board/src/conversation/header/`、`apps/board/src/conversation/session/use-agent-quota.ts`。
   - 核心测试：手工放置转存文件与 `by-pid` 索引驱动后台集成测试（单窗/双窗、5h 已重置而 7d `>= 80%` 照亮红点、拨钟越过 `staleAt` 页面不刷新即变「已过期」且红点消失、无数据显 `—`、接口防泄露埋错必红）、桌面与 iPhone 375px 触屏 `.tap()` E2E、以及 `pnpm run verify:real --clean`。
5. **小单 3（全链路端到端 + 埋错 #2 + 真机隔离验证）**
   - 文件：全链路 E2E 测试文件（假 Claude Code 含自定义 `CLAUDE_CONFIG_DIR` 与 `refreshInterval` 重复喂同一份额度 → 真包装命令 → 真转存 + `by-pid` → 真后台 → 真看板页头）。
   - 核心测试：**埋错 #2（弄错 `session_id`/`by-pid` 对应关系，端到端必红）**；`pnpm run verify:real`（经 `claude --settings <临时文件>` 单次注入，核对 `--resume` 与 `/clear` 后 `by-pid` 跟随更新、输出为空时不增空行，绝不动本机真实设置）并跑 `--clean`。

## 参考与外部调研出处

- **Claude Code 官方文档（Customize your status line）**：<https://code.claude.com/docs/en/statusline.md>（2026-12-20 核实：`statusLine` 字段、`rate_limits.five_hour`/`seven_day` 格式、刷新触发与 300ms 防抖、退出码与 `COLUMNS`/`LINES` 契约）。
- **sirmalloc/ccstatusline**（MIT）：<https://github.com/sirmalloc/ccstatusline>（核实 `StatusJSON.ts` 中 `rate_limits` 可选与多窗口形态；不拷贝代码）。
- **jarrodwatts/claude-hud**（MIT）：<https://github.com/jarrodwatts/claude-hud>（核实 `settings.json` symlink 安全原子写入、权限保留、原有 `statusLine` 保护与 macOS/Linux bash 执行；不拷贝代码）。
- **Owloops/claude-powerline**（MIT）：<https://github.com/Owloops/claude-powerline>（核实零额外 API 消费 `stdin` 额度模式；不拷贝代码）。

## 盲审记录（决定第 8 条）

- **第 1 轮**：另起另一家模型 Claude（`side-reviewer-972`）独立盲审，结论为「改了再过」，提出 12 条必改项（M1–M12）；已逐条修订并过词汇表自检。
- **第 2 轮**：另起另一家模型 Claude（`side-reviewer-972-r2`）复审，确认 M2、M5、M7、M10–M12 到位，并提出 9 条残余必改项（N1–N9：原命令只认包装脚本内嵌环境变量且运行时不读状态文件、统一定义 `ORCA_STATUSLINE_SHELL`、包装脚本 `exec` 启动 Node 与 macOS `ps` 取父进程、下游 `stdin` `EPIPE` 防护、CLI 统一解析包装脚本内嵌 `stateDir` 且还原失败保留包装脚本、`packages/contract` 子路径导出 `./session-quota-leaf`、统一 `by-pid` 五字段、包装脚本权限 `0700`、补齐 2a/2b 精确零冲突文件清单）；已逐条修订进本页。
- **第 3 轮**：另起另一家模型 Claude（`side-reviewer-972-r3`）快速复核 N1–N9，结论为「通过」，确认全部必改项到位、词汇表 0 违规、`validateAdrContent` 通过、2a/2b 文件清单严格零重叠，并吸收其 6 条收尾建议后定稿。
