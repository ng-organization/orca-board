# 额度页的数据来源、缓存策略与共享接口

看板新增「额度」页，按 AI 程序分组展示每个账号的 5 小时与 7 天用量和重置时间，并为后续对话页头上下文圆圈（#737）提供共用的账号额度数据层。照决定第 95 条②（对应工单 #738）。

## 背景与目标

交办人同时使用多组 AI 与多个账号，需要在看板中一眼看清每个 AI 程序各账号还剩多少、哪个号快满或已用满、何时重置。后续 #737 的对话页头上下文圆圈点开后也要查看同一份账号用量并在达到 80% 时提示红点，两处共用同一套数据契约与后端服务。

核心约束：
1. **配置驱动，不写死工具名**：每个 AI 程序用什么命令查额度写进本机配置，不写死在代码里（照决定第 94 条③的思路）；未配置命令的 AI 程序显示「查不到」并说明缺什么。
2. **防泄露优先**：账号只显示编号或由 orca-board 自己配置的短名，绝不读取工具里的别名，绝不采集、缓存、返回或记录邮箱、组织名、本机绝对路径与命令标准错误内容。
3. **不花额度、不触发上游限流**：查额度不消耗模型额度；按需拉取加服务端缓存与刷新冷却，不每次打开页面就执行命令，也不常驻后台定时轮询。
4. **状态分明**：实测用量（百分比、进度条与重置时间；用满 100% 标红并写明几点重置）、「不限」（仅当工具或标准输出明确表示无此窗口限制）、「—」（工具未上报该窗口，不臆测为不限）、「查不到」（未配置、登录过期、免费号无数据、请求受限或命令失败）。

## 定了什么

### 1. 配置结构与数据来源

沿用 `apps/server/src/adapters/config-schema.ts` 已有的 `[providers.<provider>]` 配置，并补充服务端 `[quota]` 运行参数；账号短名**不另起新表**，直接复用 ADR 0026 §2 第 4 点按 `herdr-core` 机器 `id`（本机为 `m1`）建立的「短名 → 本机账号编号」映射表（全部留在服务端配置校验，保持 `quota_command` 不进入 `packages/host-runtime` 共享配置）：

```toml
[quota]
cache_ttl_seconds = 180              # 默认 3 分钟（30..3600）
min_refresh_interval_seconds = 30    # 手动刷新最小冷却（5..300）
timeout_seconds = 30                 # 单命令超时（3..60；兼容带 --refresh 的全量查询）

[providers.claude_code]
quota_command = ["cswap", "list", "--json"]

[providers.agy]
quota_command = ["agy-swap", "list", "--json"]

# 与 ADR 0026 §2 第 4 点共用同一张按机器 id 映射的账号短名表（不另起 providers.*.account_names）
# 额度页按本机机器 id（m1）反查编号对应的短名；#737 按 orca.account 短名正查本机编号
# 仓库示例一律用假短名与假编号；ADR 0026 M4 扩展薄适配参数时兼容同一映射项
[accounts.m1.claude_code]
claude-main = "1"
claude-ultra = "2"

[accounts.m1.agy]
agy-lead = "1"
agy-worker = "2"
```

数据来源规则：
1. **已配置 `providers.<id>.quota_command`**：在后台所在本机以干净子进程环境（`buildScrubbedSubprocessEnv`）直接执行 argv（不经 shell 拼接），解析 stdout JSON。识别格式按 JSON 载荷结构特征判定，不按命令名写死，按标准格式 → `agy-swap` → `cswap` 的顺序判定，先命中为准：① 顶层含 `orcaQuotaSchemaVersion: 1` → 开放标准格式；② 顶层含 `schemaVersion: 1` 且顶层带 `backend`（或 `accounts[].usage` 含 `gemini-*` / `3p-*` 桶）→ `agy-swap` 格式；③ 顶层含 `schemaVersion: 1`、顶层不含 `backend` 且 `accounts[]` 含 `usageStatus` / `plan` / `usage.fiveHour` / `usage.sevenDay` → `cswap` 格式。
   - **公开标准 JSON 格式（第一公民，`orcaQuotaSchemaVersion: 1`）**：任何外部脚本或第三方工具按此结构输出 stdout 即可接入，不绑定任何个人本机工具。每个窗口必须显式声明 `status`（`"measured"` | `"unlimited"` | `"unavailable"` | `"not_reported"`）；缺失字段一律记为 `"not_reported"`（显示 `—`），绝不推断成 `"unlimited"`。
   - **内置兼容 `cswap list --json`（`schemaVersion: 1`）**：
     - 仅当 `usageStatus === "ok"` 且 `usage` 非空时读实测值；
     - 仅当 `usage.source !== "headers"`、`usage.sevenDay` 存在且 `usage.fiveHour` 缺失（工具明确表示该档位无 5 小时窗口，如 Ultra）时，将 5 小时窗口标为 `"unlimited"`；若来自 header probe（`usage.source === "headers"`）缺窗则标 `"not_reported"`（显示 `—`）；
     - `usage.scoped` 中按模型单列的周限归入账号的 `extraPools`；
     - 当 `usageStatus !== "ok"`（实测 `cswap` 被限流或无数据时 `usageStatus` 为 `"unavailable"`，具体原因在 `usageError` 如 `"http-429"` 并带 `usageRetryAt`，免费/取消号可结合 `plan` 字段判定）时，账号主状态标为 `"unavailable"` 并按 `usageError` / `plan` 映射原因码（`http-429` → `rate_limited`、认证失败或过期 → `login_expired`、免费档无数据 → `free_plan`、其余 → `no_data`），**绝不把过期的 `lastGoodUsage` 当作实时用量画成正常进度条**，仅提取 `lastGoodFetchedAt` 与 `usageRetryAt` 作为次要字段（`lastKnownAt` / `retryAt`）供提示「上次读到：X 前」；
     - 丢弃工具预拼的英文 `clock` 与 `countdown` 字符串，只取 ISO 时间戳 `resetsAt`，由看板按所在设备本地时区格式化。
   - **内置兼容 `agy-swap list --json`（`schemaVersion: 1`）**：
     - `gemini-5h` 与 `gemini-weekly` 映射到主列 5 小时与 7 天；**当 `gemini-5h` 缺失时标为 `"not_reported"`（界面显示 `—`），绝不推断成 `"unlimited"`**（缺 `gemini-5h` 的账号常见于周额度已满或接近满额的情况）；若同账号 7 天窗口已达 100%，整行仍标已用满；
     - 若存在 `3p-5h` / `3p-weekly`（经由 agy 调用第三方模型的额度），归入 `extraPools`（`poolKey: "third_party"`），仅在有数据时于该账号行内下方附一行小字展示；
     - 提取 `runningInstances[].{ pid, accountNumber }` 供服务端内存索引进程号到账号编号的映射（用于 #737），同时立即丢弃 `runningInstances[].account` 字段。
2. **未配置 `quota_command`**：不读取任何本机日志、不读取系统钥匙串或 OAuth 令牌、不发起第三方私有接口请求；直接返回该 AI 程序状态为 `"unavailable"`（原因码 `not_configured`），看板显示「查不到」并给出在 `~/.config/orca-board/config.toml` 配置 `quota_command` 的简短指引。

### 2. 缓存、数据年龄与容错

- **按需拉取 + 内存缓存**：不启常驻定时轮询。请求命中 `cache_ttl_seconds`（默认 180 秒）内缓存时直接返回，切换或打开页面不重复执行命令。
- **真实数据年龄（「更新于」）**：工具自身可能带缓存（如 `cswap` 180 秒缓存、`agy-swap` 不带 `--refresh` 时读本地缓存）。每个账号与分组的 `dataUpdatedAt` 取「工具上报的 `usageFetchedAt`（或 `now - usageAgeSeconds`）」与「本次命令完成时间」中**较旧**的那个，不把缓存命中时间伪装成最新采集时间。
- **并发单飞去重**：同一时刻多个请求（额度页多端打开或 #737 同步读取）对同一 AI 程序只跑一次子进程。
- **手动刷新冷却**：`refresh: true` 绕过服务端缓存；若距上次实测执行未满 `min_refresh_interval_seconds`（默认 30 秒），返回当前缓存与 `nextManualRefreshAt`，防止连点触发上游限流。
- **超时与进程组清理**：单命令默认超时 30 秒，超时后按 `github-cli.ts` 同款机制终止整个进程组（`SIGTERM` → 宽限期 → `SIGKILL`）。
- **单程序故障隔离与过期降级**：单个 AI 程序命令缺失（`ENOENT`）、超时、非零退出或 JSON 非法不影响其他程序。若该程序有上次成功缓存，刷新失败时保留旧缓存并标 `stale: true` 与 `refreshErrorReason`，顶栏温和提示，页面仍可读。
- **仅在后台所在本机执行**：不跨远端机器重复轮询同一批账号，避免多机撞限流。

### 3. 共享数据契约、#737 对接与防泄露

在 `@orca-board/contract` 新增 `quota` 子契约（挂载于共享 API 前缀，仅交办人 bearer 鉴权，`exposeToAiCli: false`，与 `ci` / `issues` 一致）：

- **接口**：`GET /quota`（`quota.list`，输入 `{ refresh?: boolean }`）
- **核心结构**：
  - `QuotaWindow`（辨别联合）：
    - `{ status: "measured", usedPct: number, resetsAt: IsoTimestamp | null }`
    - `{ status: "unlimited" }`
    - `{ status: "not_reported" }`（界面显示 `—`）
    - `{ status: "unavailable", reason: QuotaUnavailableReason }`
  - `QuotaUnavailableReason`（固定枚举，映射到双语词典 `errors.quota.<reason>`）：
    `not_configured` | `command_not_found` | `not_logged_in` | `login_expired` | `rate_limited` | `free_plan` | `timeout` | `parse_error` | `command_failed` | `no_data`
  - `QuotaAccount`：
    - `accountId`：**仅使用账号编号**（如 `"1"`、`"2"`；标准格式单号无编号时用 `"default"`），绝不使用别名作键；
    - `slotNumber: number | null`、`shortName: string | null`（只从 ADR 0026 那张按机器 `id` 映射的账号短名表在本机 `m1` 下反查，绝不读外部工具的 `alias`）；
    - `active: boolean`、`disabled: boolean`、`planLabel: string | null`（仅白名单标准档位名 `Pro` | `Max` | `Ultra` | `Free` | `Team` | `Plus`）；
    - `fiveHour: QuotaWindow`、`sevenDay: QuotaWindow`、`extraPools: QuotaExtraPool[]`；
    - `status: "ok" | "unavailable"`、`unavailableReason: QuotaUnavailableReason | null`、`dataUpdatedAt: IsoTimestamp | null`、`lastKnownAt: IsoTimestamp | null`、`retryAt: IsoTimestamp | null`。
  - **共用阈值纯函数**（放 `@orca-board/contract`）：实测 `>= 100` 为 `exhausted`（标红），`>= 80` 为 `high`（额度页琥珀色，#737 页头出小红点），其余 `normal`。
- **为 #737 预留「这个 AI 用哪个号」的三级认法**（照 #737「不猜」，**绝不拿工具全局 `active` 当作某终端在用的号**，并与 ADR 0026 §1 对齐）：
  1. 读终端标签 `orca.account` 里的**账号短名**（ADR 0026 §1），通过 ADR 0026 那张按机器 `id`（本机 `m1`）的「短名 → 编号」映射表查到本机账号编号 `accountId`，再按 `(provider, accountId)` 匹配；
  2. 工具上报的「进程号 → 账号编号」映射（`agy-swap` 的 `runningInstances[].{ pid, accountNumber }` 已有，结合主干已有 `apps/server/src/adapters/process-tree.ts`，仅当 `pid` 落在当前终端进程树内才认；`cswap` 暂无此字段，后续在 `cswap` 另补，orca-board 侧先留统一接口）；
  3. 两级都认不出时算没查到，必须带原因：终端没带标签是 `account_not_identified`，标签上的短名在配置里找不到是 `account_label_unmapped`；认出了编号、额度命令的结果里没有它是 `account_not_listed`。界面写「查不到 · 原因」，不拿工具当前账号顶上；`—` 只留给查到了账号、工具没报某个窗口。没带标签的 Claude Code 对话另有自报一级，见 [ADR 0029](0029-claude-statusline-session-quota.md)。
  - 同时，#737 选哪组窗口按该 AI **正在使用的模型**决定：例如 `agy` 上运行 Claude/GPT 模型时读取该账号 `extraPools` 中的第三方模型 5 小时/7 天窗口，80% 红点按所选窗口计算。
- **防泄露多层兜底**：
  - 白名单字段提取：解析器当场丢弃 `email`、`alias`、`organizationName`、`organizationUuid`、`cwd`、`account` 与全部 `stderr`；
  - 失败日志安全：解析或校验失败时只记录退出码、耗时、stdout 字节数、字段路径与错误类别，**绝不记录 Zod 报错中的原始输入值**；
  - 出口兜底：响应发往看板前对所有字符串字段再过一遍邮箱正则拦截，命中即清除并记匿名告警。

### 4. 目录归属与界面规范

- **目录归属**：遵守 ADR 0012「一个功能一个文件夹、名字出自登记词表」，在 `tools/layout/vocabulary.ts` 登记顶层功能词 `quota`（作为单独 `check-adjustment` 改动），代码分置于 `packages/contract/src/quota/`、`apps/board/src/quota/`、`apps/server/src/service/quota-*.ts`、`apps/server/src/adapters/quota-*.ts` 与 `apps/server/src/api/quota-handlers.ts`。
- **界面**：入口放左栏底部导航行（`设备 · 工单 · CI · 额度 · 中/EN`），照交办人已点头的定稿样子图（归档路径 `docs/design/quota-mockup.html`）与 `docs/design/ui-v2/`、`docs/ui-copy.md` 实施（并按本 ADR 两处收口：未配的 Codex 不做本地日志退路一律写「查不到」，`agy` 缺 `gemini-5h` 显示 `—` 不写「不限」）。

### 5. 交办人本机如何出真数据（上线交接）

- 本机 `~/.config/orca-board/config.toml` 当前尚未创建；已核实系统常驻服务的搜索路径已包含常用命令目录，且 `cswap list --json` 与 `agy-swap list --json`（不带 `--refresh`）的常规耗时均远低于 30 秒超时上限。
- 照决定第 65 条④，实现功能的工人不得碰交办人在用的配置目录与服务；照决定第 65 条②，由换新在用看板的人（对接）在功能合入并升级在用看板时，于本机 `~/.config/orca-board/config.toml` 新建并写入 `[providers.claude_code]` 与 `[providers.agy]` 的 `quota_command`（及可选按机器 `id` 映射的 `[accounts.m1.*]` 短名，绝不进公开仓库），重启服务后当场核对看到真实用量且无隐私泄露。
- 仓库内所有文档示例、测试与夹具一律使用假编号与假短名。

## 考虑过的做法

### 1. 无 `quota_command` 配置时的退路

- **做法 A：后台直接读取系统钥匙串或本地凭据请求 Anthropic `/api/oauth/usage` 与 Google 私有接口**
  - 好处：单号机器不装切换工具也能看实时用量。
  - 不选：macOS 后台读钥匙串易弹授权框或失败；刷新令牌可能顶掉正在用的登录；`/api/oauth/usage` 限流极严易触发 429；把多账号工具职责并进公开看板扩大了安全边界。
- **做法 B：未配命令时扫描 Codex 等本地会话日志推算限流**
  - 好处：不发网、不碰凭据。
  - 不选：与工单 #738「没配的程序显示『查不到』」冲突；本地日志无法得知限额上限且漏算其他设备与网页端用量，容易显示看似准确实则失真的数字；照决定第 63 条第一版先做顺交办人自用，不额外铺设未要的功能。
- **做法 C：配置驱动 + 公开标准 JSON 格式 + 内置兼容 `cswap`/`agy-swap`，未配置一律写「查不到」并给配置提示（选这个）**
  - 好处：严格贴合 #738 与决定第 94 条③；公开标准格式即内部统一结构的薄映射，几乎不增加工量，也为第二版他人接入留好标准口子。

### 2. 缺失窗口如何展示（`agy` 缺 `gemini-5h` 与 `cswap` Ultra 缺 `fiveHour`）

- **做法 A：所有工具缺 5 小时字段一律推断为「不限」**
  - 好处：规则单一。
  - 不选：实测 `agy-swap` 缺失 `gemini-5h` 时多见于周额度已达 100% 或接近满额的账号，并非无 5 小时限制；一刀切会误导交办人以为满额号「不限」。
- **做法 B：仅工具明确语义或标准协议明写 `unlimited` 才显示「不限」，其余缺失统一显示 `—`（选这个）**
  - 好处：区分「明确无限制」与「工具未上报」，避免把满额号误报成不限。

### 3. 账号短名来源与账号键设计

- **做法 A：直接读取外部工具的 `alias` 并允许用 `alias` 做账号键**
  - 好处：不用在 orca-board 另配一遍。
  - 不选：实测工具里的 `alias` 多数为人名样子，按 `docs/privacy-words.md` 属于隐私、不能进截图；用别名作键在改名后会打断对应关系。
- **做法 B：丢弃工具 `alias`，短名只从 ADR 0026 那张按机器 `id` 映射的「短名 → 编号」表在本机反查（不另起 `providers.*.account_names`），账号键只用编号（选这个）**
  - 好处：从源头杜绝人名入屏；全系统只有一张账号短名表，既不会出现两张表漂移，也让 #737 第一级用 `orca.account` 短名查编号后能与额度页的 `accountId` 精确对上。

### 4. `agy` 第三方模型池（`3p-5h` / `3p-weekly`）展示方式

- **做法 A：只展示 Gemini 窗口、忽略第三方模型池**
  - 不选：会漏看真实卡人的额度（实测存在 Gemini 周额度未满但第三方模型周额度已 100% 的号）。
- **做法 B：同一账号拆成两行**
  - 不选：违背决定第 95 条②「一个号一行」，账号多时列表拉长近一倍。
- **做法 C：保持一个号一行，仅在有第三方模型或按模型单列周限时于行内下方附一行小字（选这个）**
  - 好处：既守住一账号一行与快速扫视，又不遗漏真实限额，并直接支撑 #737 按在用模型挑格子。

### 5. 目录归属与刷新策略

- **目录归属**：对比「塞进 `agents/` 躲检查」与「按 ADR 0012 建 `quota/` 并登记词表」，选后者；额度页是独立顶层页面，走规范的 `check-adjustment` 登记词表更清晰且不破坏目录边界。
- **刷新策略**：对比「每次打开现查」「后台常驻定时轮询 + SSE」与「按需拉取 + 3 分钟缓存 + 单飞去重 + 30 秒冷却 + 真实数据年龄」，选后者；无人看时不空耗上游限流，有人看时秒开且如实反映数据新旧。

## 参考与外部调研出处

- **CodexBar**（`steipete/CodexBar`，MIT）：<https://github.com/steipete/CodexBar> — 借鉴按 AI 程序分组与 5 小时 / 7 天双窗口呈现；不拷贝代码。
- **ccusage**（`ryoppippi/ccusage`，MIT）：<https://github.com/ryoppippi/ccusage> — 核实本地日志局限（只统计消耗、无订阅上限与跨端用量）；不引入代码。
- **Claude Code OAuth 用量端点限流社区讨论**：<https://github.com/anthropics/claude-code/issues> — 社区讨论反映 `/api/oauth/usage` 高频易触发 429，故默认不直连、采用分钟级缓存与刷新冷却。
- **工具 JSON 契约核实（2026-12-18）**：`cswap list --json`（`schemaVersion: 1`，180 秒缓存，Ultra 在非 header 来源下不出现 `usage.fiveHour`）与 `agy-swap list --json`（`schemaVersion: 1`，含 `gemini-*`/`3p-*` 与 `runningInstances`；缺 `gemini-5h` 时多见于周额度已满）。

## 盲审记录（决定第 8 条）

- **第一轮**：另起另一家模型 Claude 盲审，结论为「改了再过」，提出 5 条必改与 5 条建议改；按意见修订后进入复审。
- **第二轮**：按复审意见将账号短名表和 `orca.account` 认号与 ADR 0026 对齐，并按真实 `usageError` 字段映射限流原因，按第 2 轮复审意见修订后经对接核对放行。
