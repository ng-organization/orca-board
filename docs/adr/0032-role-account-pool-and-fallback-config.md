# 角色账号池、模型分档策略、默认开发设备与备选配置

工作组起角色时，角色表支持声明模型能力三档与「最低模型档」只升不降约束、默认开发设备组（`@dev`）与按设备负载准入排队、有序账号短名池与按「剩余额度÷离清零小时数」及负载挑号、键表式有序备选配置、角色分档继承（`extends`）、第一层旁活角色类型约束以及 `[limits]` 可调阈值；后台复用已有额度数据层与 `herdr-core` 在跑终端标签完成「两轮非阻塞求值 → 先挑空闲设备（忙/断开/探测超时则入后台异步 FIFO 队列，绝不悄悄退回主控机）→ 再按该设备账号映射挑号并逐号核对固定模型编号」的闭环，把不含用量百分比、绝对路径与真实机器名的挑号/选设备依据落入花名册、上报与看板页面。对应功能工单 #1008、#1009 与 #1066（照决定第 40［编排配置的环境变量覆写由第 119 条收口为仅测试用］、50 条③、63、69、94、96、101、105、107、109、112、115、117、118、119、120、128 条；决定第 115 条成文时暂称 ADR 0030，因 0030、0031 已先行合入，定稿顺延为 ADR 0032；写代码队列、按项目固定干法与工人 AI 程序及配置修改命令细则归工单 #1138 另立 ADR，本篇只引用边界不重复定义）。

取代：ADR 0024「取代」段中「`ADR 0020、0023 里中枢、快车道、账号池换号、每件活记账那几部分`」里的「账号池换号」一项中「起角色时按额度和负载挑号」部分（仅恢复起角色前按账号池挑号；ADR 0020、0023 的中枢、快车道、每件活记账继续废止（2026-12-23「每件活记账」一项已被取代：改由后台只记不管地自动记流水账，见 [ADR 0036](0036-work-journal.md)，中枢、快车道照旧废止；原文保留作历史）；额度用完后的自动换号重起归工单 #1013，换另一组号或另一个 AI 程序走本篇备选配置）。
补充：ADR 0026 §1（花名册成员、排队与未读排队事件记录、实际生效模型档位、白名单 AI 视图与无敏感信息失败记录）、ADR 0026 §2（三层表驱动配置、模型分档、设备组 `@dev`、远端约定路径 `[remote_paths]` 与统一账号表）、ADR 0027（额度数据层向编排挑号提供共享缓存、统一账号映射与 `agy-swap` 限流/隔离标志）。

## 为什么要定这个

1. **现有产品缺口**：
   - ADR 0026 §2.4 每个角色仅支持单个 `account_alias` 与单个 `machine`，命令行程序默认全落在主控机，起角色时不看额度、不按负载打散、也不把开发重活默认放到开发设备上；
   - 角色只写死单一模型，缺少模型能力分档与「可往上换、不自动降档」的硬约束，无法在并行干命令行工人以及审查、验收、调研角色上优先利用免费或划算资源并在额度或可用性不足时按候选顺序自动切换；
   - 角色表缺少分档复用与旁活角色约束，且 `config.toml` 的 `[accounts.*]` 与 `orchestration.toml` 的 `[[account_bindings]]` 曾存在两张账号映射表及 `m1` 与本机核心 ID 键不统一的问题。
2. **开发期已实测暴露的故障**：
   - **主控机过载雪崩**：实测主控机（18 核）同时跑 14 个工作组且多组 Vitest 并行时，1 分钟负载冲到 200–358，导致后台服务重启起不来、读对话大量失败、测试被拖出偶发失败，而同一时刻开发设备（32 核）负载仅 0.02；
   - **并发撞号与 5 小时撞墙**：多角色并发起动全部落到同一个账号，短时间打满 5 小时窗口导致干活中途中断；
   - **单纯按最早重置时间排序的缺陷**：若某号只剩很少额度但离清零还有多天，单纯按「最早重置」会继续榨干该号，而真正应先消耗的是单位剩余时间里剩得最多的号（「剩余额度÷离清零小时数」最大）；
   - **模型核对误判与池外借号失控**：读模型列表命令出错被当成无该模型悄悄跳过；池外快清零账号被闲置浪费，而无约束借号又会误借对接专用号或造成并发扎堆；
   - **不可追溯**：事后（尤其挑号、选设备或排队失败时）查不出为何选中某号/某设备或跳过了哪些候选，也缺乏按单核对审查模型（Sonnet vs Opus）合入后返工率的结构化依据。
3. **为什么要写 ADR**：模型能力分档、`min_model_tier`、设备组 `[machine_groups]` 与 `@dev`、`[remote_paths]`、账号池、统一账号绑定、备选配置、`extends`、异步排队接口与 `[limits]` 是每个安装者的 `~/.config/orca-board/orchestration.toml` 本机覆盖及外部调用契约都要遵循的公开接口，一旦落地难以反悔；本篇局部改写 ADR 0024 并收口 ADR 0026 / 0027；且在模型分档、挑号比值、预写测试与工人不同家先后、默认开发设备边界与按资源分队的异步 FIFO 排队上存在实质架构取舍。

## 定了什么

### 1. 职责边界：orca-board 与外部换号工具的分工

- **orca-board 负责**：三层配置合并与校验、模型三档与最低模型档硬校验、统一账号短名与机器键解析、设备组解析与跨设备实时负载探测、按资源分队的异步 FIFO 准入排队、基于共享额度缓存与活跃终端负载的纯函数挑号排序、目标设备逐号模型可用性核对、备选配置两轮求值与正反向「不同家」复核、无敏感信息挑号/选设备依据落盘与看板展示。全系统所有挑号（工作组 `spawn` 与 #1013 额度用完换号重起）**唯一共用本篇的 `rankAccountCandidates` 与 `selectAccountForRole`**，绝不维护第二套挑号排序。
- **外部换号工具（`cswap`、`agy-swap`、自定义适配）负责**：账号登录态、刷新令牌存储、隔离家目录及单号进程启动包装（`[[account_bindings]]` 薄适配），以及只读额度 JSON 输出（ADR 0027 `quota_command`）。orca-board 绝不读取、存储或转发凭据、邮箱或外部工具别名。
- **禁止换号工具暗中自动换号与正确处理 `--require-session`**：
  - 实测 `agy-swap` 0.3.2 源码（`cmd_run`）：未传 `--no-failover` 且 `run.failover` 开启时，`agy-swap run` 会进入交互式配额监视循环并按 `--strategy` 自动换号，导致 `orca.account` 标签与实际运行账号漂移。因此 `wrapCommandWithAccountBinding` 对内置 `agy_swap` 适配**一律由代码强制注入 `--no-failover`，紧跟在 `run <accountRef>` 之后、`extraArgs` 之前**；配置校验**硬拒绝**在 `extra_args` 中写入 `--`（所有换号适配），并在 `agy_swap` 的 `extra_args` 中拒绝 `--strategy` 及其 argparse 前缀缩写（`--st`..`--strategy` 及 `=...`，不误拦 `--share-history` 等合法选项），报出精确 TOML 行号。
  - **不默认注入 `--require-session`**：实测 `cswap run --help` 与 `agy-swap` 0.3.2 `cmd_run` 均表明 `--require-session` 在目标号恰为当前默认登录时拒绝启动。默认不加该参数（权衡见「考虑过的做法」第 8 节）；仅当交办人在绑定 `extra_args` 显式写了 `--require-session` 时，在目标设备为主控机本机的场景下优先按额度数据 `active === true` 标为跳过（原因码 `account_is_default_login`），远端设备或额度未知时交单号核对处理。
  - `cswap run` 仅跑单个指定账号，无自动换号循环。

### 2. 统一账号表、机器键与额度来源映射（1008-1 / #1045 实现）

收口 `config.toml` 的 `[accounts.<machineId>.<provider>]`（ADR 0027）与 `orchestration.toml` 的 `[[account_bindings]]`（ADR 0026 M4）及本机键不一致问题：

1. **单一权威表与过渡一致性校验**：确立 `[[account_bindings]]` 为全系统账号短名映射权威表。过渡期内兼容 `config.toml` 的 `[accounts.<machineId>.<provider>]`：
   - 由 `binding.adapter` 推导对应额度来源（`cswap` → `claude_code`、`agy_swap` → `agy`）；过渡期一致性校验仅拿纯正整数 `accountRef` 与 `[accounts.*]` 比对，冲突或同机器同短名跨两个 provider 时加载阶段直接报错并指明来源与行号，**报错信息严禁回显 `account_ref` 原值**（防止邮箱泄露）；
   - 额度页反查短名、#737 页头认号、工作组挑号与命令包装四处统一调用同一解析函数：优先读 `[[account_bindings]]`，再兼容合并仅写在 `[accounts.*]` 中的短名；
   - **过渡期收尾条件**：交办人本机配置迁入 `[[account_bindings]]` 并验证后，单开清理单移除 `config.toml` 的 `[accounts.*]` 兼容分支。
2. **统一本机机器键（`m1` ≡ `localCoreId`）**：
   - `resolveAccountBindingForMachine(bindings, targetMachineCoreId, localCoreId, accountAlias)` 在目标设备为主控机本机时将 `machine_id = "m1"` 与主控机 `localCoreId` 视为等价；
   - 服务端真实启动路径以动态取值函数 `getLocalCoreId` 接通 `QuotaService`，并在连上 `herdr-core` 拿到 `localCoreId` 后执行本机同名重复校验；同一账号短名在本机同时以 `"m1"` 和 `localCoreId` 声明两条绑定时判重复并报行号。
3. **额度来源按 `adapter` 映射（不按自定义 `program.id` 猜）**：
   - `builtin:claude_code` → `claude_code`、`builtin:agy` → `agy`、`builtin:codex` → `codex`；`custom` 与 `builtin:gemini_app` 返回 `null`（无额度来源）。只有 `binding.adapter === "cswap" | "agy_swap"` 的纯正整数 `accountRef` 参与匹配 `QuotaAccount.accountId`。

### 3. 角色账号池与挑号规则（#1008）

#### 3.1 角色表单字段多态与测试期环境变量覆写

- `account_alias` 单字段接受单个字符串或有序非空字符串数组（最多 32 项、不可重复、须符合 `AccountAliasSchema` 非纯数字语义短名），统一归一化为 `accountAliases: readonly string[]`；本机覆盖整值替换默认层；
- **环境变量仅限测试使用（照决定第 119 条）**：日常修改编排配置统一走配置命令写入本机覆盖文件、留记录并从下一张单起生效（命令与写代码队列细则归 #1138 另立 ADR），不再以环境变量作为日常运行期覆写入口；既有 `ORCA_ROLE_<ROLE>_*`（`_AI_PROGRAM`、`_MODEL`、`_MACHINE`、`_ACCOUNT` 四个后缀，其中 `_ACCOUNT` 为单个字符串）保留仅供自动化测试注入，测试期仅作用于被点名角色的主配置、不改 `fallbacks`；在正式运行入口关闭/收口角色环境变量覆写的落地归工单 #1138（1009-1 先保持测试期覆写能力与加载校验）；
- `mode = "gemini_app"` 的角色在主配置及每条备选展开生效后，账号列表长度大于 1 直接报精确行号；单号或空列表时 `geminiAppSlotScope` 使用实际选中短名；
- 仓库默认 `orchestration-tables.toml` 不写任何账号短名或设备名；未声明 `account_alias` 沿用目标设备默认账号。
- 角色级可选配置：`account_selection_strategy`（`"quota_and_load"` 默认 | `"ordered_first_available"`）、`allow_borrow_expiring`（布尔值，默认 `false`）。

#### 3.2 额度快照复用、三态分类、5 小时快满过滤与 `limitedPools`/`quarantined`

- **共享只读缓存**：`WorkGroupService` 注入可选 `QuotaService`，起角色时调用 `quotaService.listQuota({ refresh: false })` 复用 ADR 0027 3 分钟缓存与单飞去重；`selectAccountForRole` 支持可选 `forceRefreshQuota?: boolean`（供 #1013 换号重起在 30 秒冷却允许范围内触发刷新）。
- **窗口匹配、不串池与 `agy-swap` 字段实证**：
  - `agy` 运行 `claude-*`/`gpt-*` 第三方模型时**只读 `extraPools` 中的 `third_party` 池，缺失时按额度未知处理，绝不退回主列（gemini）窗口或 `rateLimited`**；运行 `gemini-*` 读主列；`claude_code` 在主列与匹配模型的 `scoped` 池中取有效已用百分比最高的瓶颈窗口（后续算比值时，剩余量与离清零小时数**必须取自同一个瓶颈窗口**）。
  - **已重置窗口**：实测窗口 `resetsAt !== null && Date.parse(resetsAt) <= nowMs` 按已重置处理（`usedPct = 0`、视为新周期未开始倒计时）。
  - **`limitedPools` 与 `quarantined` 防泄露解析**：`quota-parsers.ts` 白名单解析 `agy-swap` JSON 的 `limitedPools["gemini"]` / `limitedPools["3p"]`（即使账号查询失败也保留 `limitedPools["3p"]` 生成 `third_party` 额外池）与 `quarantined: true`，经 `normalizeIsoTimestamp` 校验 `until` 后映射，**立即丢弃 `reason` / `quarantineReason` 文本**；冷却已过期（`rateLimitedUntil <= nowMs`）按未限流放行。
- **三态分类与多原因固定优先级（纯函数记录主原因与全部命中原因）**：
  1. **不可挑（跳过）**：
     - `no_target_binding` / `adapter_incompatible`；
     - `account_is_default_login`（目标设备为主控机本机、绑定 `extra_args` 显式含 `--require-session` 且 `active === true`）；
     - `recently_exhausted`（经 `excludeAccountAliases` 显式排除，供 #1013 换号重起防旧缓存挑回刚耗尽的号）；
     - `account_disabled` / `account_quarantined` / `account_unusable`（`disabled` / `quarantined` / `login_expired` / `not_logged_in` / `free_plan`）；
     - `quota_exhausted`（目标瓶颈窗口 7 天或 5 小时尚未过重置时间且 `usedPct >= limits.accountQuotaCapPct`——默认 `100`；即使数据超 `quota_max_stale_seconds`，因同一窗口内用量单调不减，仍直接跳过不降级成未知）；
     - `five_hour_quota_high`（目标池 5 小时窗口尚未过重置时间且 `usedPct >= limits.fiveHourQuotaCapPct`——默认 `90`，可调 `1..100`——实现「5 小时档快满的不挑」；数据过旧未过重置时间时同上仍直接跳过）；
     - `pool_rate_limited`（目标池 `rateLimited === true` 且冷却未过期）。
  2. **额度未知（保留参选、带具体 `unknownReason` 子原因、绝不永久跳过）**：
     - `quota_unknown:remote_unmapped`、`missing_account`、`rate_limited`、`timeout`、`command_failed`、`parse_error`、`no_data`、`window_not_reported`（双窗均无实测值，含均 `not_reported` 或均 `unavailable`）、`stale_data`（数据过旧且未达上限）。不触发池外借号，但参与负载均衡排序。
  3. **整个 AI 程序额度不可用**：全体池内号按「额度未知」退化为按负载与配置顺序挑号，禁止借号，记 `quotaDataStatus = "unavailable"` 与 `quotaUnavailableReason`（无额度来源或未注入服务时记 `"not_configured"`）。

#### 3.3 借用快清零池外号：双向同意、对接号全口径硬禁借、余量下限与全局空闲优先

- **双向同意（默认关闭）+ 对接号全口径硬禁借**：
  1. 出借侧：`[[account_bindings]]` 字段 `lendable` 默认 `false`，仅显式 `lendable = true` 才可被借；
  2. **对接的号绝不借（按配置 + 实际在用全口径双保险）**：
     - 配置校验（含测试期套用 `ORCA_ROLE_LIAISON_ACCOUNT` 环境变量之后）：凡出现在 `roles.liaison`（主配置或任一备选）`account_alias` 中的短名，若对应绑定声明 `lendable = true`，直接抛出 `OrchestrationConfigError` 报精确行号；若其他角色池内直接写了与对接重叠的短名，加载时输出一条结构化告警日志提醒交办人；
     - 运行时 `protectedLiaisonAliases` 并集包含：① 配置里 `roles.liaison` 声明的短名；② 现读终端快照中所有在跑对接终端的 `orca.account` 标签（「哪些是对接终端」改由 [ADR 0034](0034-liaison-replacement.md) 的对接登记给出，含现任、候选和还没关的前任，不再看角色标签；其余照旧。）；③ 当对接未配短名时，主控机对应程序额度数据中 `active === true` 的默认登录号对应短名。池外借用扫描硬排除该并集；
  3. 借入侧：角色 `allow_borrow_expiring` 默认 `false`，仅显式 `true` 且 `limits.burnBeforeResetHours > 0` 时启用；
  4. 仅当当前 AI 程序额度快照状态为 `"ok"` 时扫描池外借用候选（目标设备已绑定、与当前 `aiProgram` 兼容、不在本角色池、不在 `protectedLiaisonAliases` 且 `lendable === true`）。
- **资格、余量下限与全网空闲优先**：
  - 池外号须通过全部可挑检查（含 5 小时未触 `fiveHourQuotaCapPct`、非额度未知），7 天窗口为 `measured` 且未过期，满足 `0 < hoursUntilReset <= limits.burnBeforeResetHours` 且 `100 - sevenDayUsedPct >= limits.borrowMinRemainingPct`（默认 `10`%）；
  - 仅当 **全网有效负载 `effectiveGlobalLoad === 0`** 时享有借用优先位（`idleBorrowRank = 0`）；`effectiveGlobalLoad >= 1` 后失去插队权，按正常负载与消耗速率比值打散。

#### 3.4 负载计算、限时复用现读快照与按快照过滤的保留句柄契约

- **统一账号身份键**：`${quotaSourceOrAdapter}\0${accountAlias}`（例如 `agy\0worker-a`），跨设备合并同一账号短名的活跃负载。
- **限时复用的现读终端快照（最大可用年龄 `30` 秒）**：
  - 每次进入设备与账号挑选前调用 `herdrClient.listTerminals(true)` 并记录采集时刻 `snapshotCapturedAtMs`，挑设备数重活与挑号数账号负载在 `30` 秒有效期内共用同一份快照；
  - **超龄必重取**：在每台设备执行第 1 步同步占坑之前以及每次挑号之前，若 `nowMs - snapshotCapturedAtMs > 30_000`，必须重取一份新快照再做判定，防止单轮跨多台设备或长耗时步骤（如远端 `fetch`）导致拿着陈旧快照判定。
- **完整负载并集（按终端地址去重）**：① 当前有效快照 `S` 中全网 `state === "live"` 且 `labels["orca.account"] === alias` 对应同一身份键的终端；② 离线设备上活跃工作组花名册成员；③ 本机 `QuotaService` 已知 `runningInstances` 中未带 `orca.account` 的手动进程；④ 按快照 `S` 过滤后的内存 `inFlightAccountSpawns` 保留条目。
- **`selectAccountForRole` 通用保留句柄与无竞态过滤规则（服务 `spawnWorkGroup` 与 #1013 换号重起）**：
  - 返回 `reservation: { bind(terminalAddress: string): void; release(): void }`；逐号核对换号前立即释放上一号保留；调用方必走 `try / finally`；
  - `terminalAddress === null` 设 15 分钟宽松兜底上限（设备占坑因首次远端 `clone` 已改异步单飞入队，单轮持锁步骤同样设 `15` 分钟并按步骤续期；超限自动清理并写告警日志）；
  - **按判定快照过滤、仅按时间兜底物理删除（杜绝三组并发误删）**：`bind(terminalAddress)` 后记录 `boundAtMs`，**绝不因任意第三组拿到新快照就从内存中提前物理删除该条保留**；任一组拿快照 `S` 计数时，仅当 **`S.capturedAtMs > entry.boundAtMs` 且 `S` 已包含 `entry.terminalAddress`** 时，本次计数跳过该条（已由 `S` 计入，不重复计），否则继续计入；条目本身在 `nowMs - entry.boundAtMs >= 180_000` 或收到该 `terminalAddress` 的终端结束事件时物理回收。
  - **安全不变式**：`物理回收时长（180 秒）>> 快照最大可用年龄（30 秒）`（余量 150 秒），确保任何正在用合法快照 `S` 做判定的工作组都不会遇到「`S` 里还没有新终端、内存里却已被删掉」的漏计竞态。

#### 3.5 纯函数排序规则（按「剩余额度 ÷ 离清零小时数」最大化）

纯函数 `rankAccountCandidates(input)` 置于 `packages/contract/src/work-groups/account-selection.ts`：

- **口径演进显式声明**：本篇照决定第 115 条**改写工单 #1008 原验收中「没开始倒计时的排后」一条**（落地 1008-2 时同步更新 #1008 验收文字）。未开跑满额号按完整周窗口 `168` 小时计算比值（`100 / 168 ≈ 0.595 %/h`），自然排在「剩余少且离清零还很久」的已开跑号（如剩 50%、100h 清零 → `0.50 %/h`）之前，同时排在「快清零且余量充足」的已开跑号（如剩 50%、20h 清零 → `2.50 %/h`）之后。
- **同一瓶颈窗口与确定性量化整数比值 `burnRateScore`（越大越优先，杜绝浮点容差非传递性）**：
  1. **目标池瓶颈窗口有 7 天实测（`windowScaleRank = 0`）**：
     - 窗口已重置（`resetsAt !== null && Date.parse(resetsAt) <= nowMs`）：`remainingPct = 100`，`effectiveHours = 168`；
     - 窗口倒计时中（`resetsAt !== null && Date.parse(resetsAt) > nowMs`）：`remainingPct = Math.max(0, 100 - sevenDayUsedPct)`，`effectiveHours = Math.max((Date.parse(resetsAt) - nowMs) / 3_600_000, 1 / 60)`（1 分钟下限防除零）；
     - 窗口尚未开始倒计时（`resetsAt === null`）：`remainingPct = Math.max(0, 100 - sevenDayUsedPct)`，`effectiveHours = 168`；
     - **取同一窗口**：若存在 Claude `scoped` 池且与主列并存，先定出有效已用百分比最高的瓶颈窗口，剩余量与 `resetsAt` 均取自该同一窗口。
  2. **目标池无 7 天实测、仅有 5 小时实测（`windowScaleRank = 1`）**：
     - 同样取该 5 小时窗口算 `remainingPct / effectiveFiveHourHours`（已重置或未开跑取 `5`，倒计时中下限 `1 / 60`）；`windowScaleRank` 隔离 7 天与纯 5 小时两种时间尺度。
  3. **量化为严格整数**：`burnRateScore = Math.round((remainingPct / effectiveHours) * 1_000_000)`（最大约 `6e9`，在 JS 安全整数范围内），比较器直接按整数 `-burnRateScore` 排序，严格满足数学全序与传递性。
  4. 注：当前按百分比计算比值，未区分不同订阅套餐绝对容量；若后续需要区分，可在 `[[account_bindings]]` 扩展可选容量权重，本篇暂不引入。
- **策略排序键（均升序）**：
  1. **`"quota_and_load"`（默认）**：
     `(idleBorrowRank, effectiveGlobalLoad, effectiveTargetMachineLoad, knownQuotaRank, windowScaleRank, -burnRateScore, maxRelevantUsedPct, configOrder, accountAlias)`
  2. **`"ordered_first_available"`**：
     `(idleBorrowRank, knownQuotaRank, configOrder, accountAlias)`。

#### 3.6 逐号模型核对、实测行为、防泄露与耗时预算

- 未配置 `model_check_command` 的程序（如仓库默认 `claude_code`）跳过逐号模型核对。
- 实测 `agy-swap run <ref> --no-failover -- models` 直接输出固定模型编号、短暂退出且身份不符可能向 `stderr` 打印邮箱；**经账号包装执行的核对与启动命令，返回值 `message` 与服务端日志一律剥离原始 `stderr`/`stdout`**，单测覆盖假工具 stderr 打印邮箱零泄露。
- **设备级错误 vs 单号错误**：先在目标设备跑裸探测（`127` 与 `ENOENT` 均判 `command_not_installed`），设备级失败中止该设备该程序的逐号重试；单号包装错误试下一号，并在丢弃 stderr 前识别无隔离平台错误归类为 `account_isolation_unavailable` 以跳过该设备其余非默认号；复用 `createTargetModelChecker`（缓存键 `(machine, programId, accountAlias, argv)`）；**90 秒逐号核对耗时预算作用于单次执行/单次出队全流程（排队出队后重新起算 90 秒）**。

#### 3.7 无敏感信息挑号/选设备依据落盘与 AI CLI 全链路防泄露边界

- **统一无百分比、无路径、无真实机器名落盘结构**：
  - `AccountSelectionRecord`（`strictObject`，严禁 `usedPct`、`resetsInHours`、`burnRateScore` 数值、邮箱、路径、数字账号编号、stderr）：`strategy`、`quotaDataStatus`、`quotaUnavailableReason?`、`selectedAlias`、`borrowedExpiring`、`totalCandidates`、`skippedByReason`、`skippedSample`（最多 8 条）；
  - `MachineSelectionRecord`（`strictObject`，严禁负载数值、内存数值、真实机器名、主机地址、IP、绝对路径）：`selectedMachineCode: MachineCode | null`、`queued: boolean`、`queueEntryId?: string`、`totalCandidates: number`、`skippedByReason`、`skippedSample`（最多 8 条，仅含 `machineCode` 与原因码）；
  - **同大版本扩展原因码宽容读取**：写盘与纯函数输出使用严格联合类型；读取花名册中原因码字符串时对未知原因码宽容保留（注：花名册、角色表当前仍为 `strictObject`，照决定第 63 条「给别人装的升级挪到第二版」，眼下不承诺旧版二进制读取新版花名册不报错）。
- **全面封堵真实机器名与远端路径经 AI CLI 外泄（源头收口 + 白名单视图 + 出口统一清洗三道防线）**：
  1. **源头环境变量与薄命令行收口**：注入给远端角色的 `ORCA_MACHINE` 改为 `MachineCode`（不再传 `target.hcMachineName`）；薄命令行 `resolveFromRef` 拼出的汇报 `from` 与名额 `holder` 统一发送 `terminalId`（`<machineCode>:<rawLocalId>`），`oin-<groupId>` 与 `orca-slots` 文档中同样仅存 `terminalId`，由服务端按注册表映射真实地址；
  2. **花名册白名单 AI 视图 `WorkGroupRosterAiViewSchema`（`strictObject`）**：`POST /work-groups`（`StartWorkGroupOutput.workGroup`）、`GET /work-groups` 与 `GET /work-groups/{id}` 三个出口统一返回该白名单视图——仅保留工作组基本信息、成员（`terminalId`、`machineCode`、`role`、`rootRoleId`、`aiProgram`、`model`、`modelTier`、`accountSelection`、`machineSelection` 等，**去掉 `address` 与 `stagedDir`**）、裁剪后的角色摘要（仅角色 ID、模型与档位，**去掉含真实机器名与绝对路径的完整 `pinnedTables`**）、`worktrees`（仅 `machineCode` 与 `branch`，**去掉 `repoPath`/`worktreePath`**）、`queuedSpawns`（仅 `queueEntryId`/`role`/`reason`/`targetMachineCodes`/`queuedAt`，**去掉内部重跑输入与路径**）、`pendingQueueEvents` 与 `recentSelectionFailures`；
  3. **其余 `exposeToAiCli: true` 出口与输入收口**：`SpawnWorkGroupOutput`（`machine` 用 `MachineCode`、终端用 `terminalId`）、`POST /work-groups/{id}/wait`（`terminal` 与 `queueEvents`）、`disband`（`stoppedMembers`、`releasedHolders`、`worktrees` 仅回 `machineCode`/`branch`/状态，不回 `worktreePath`）、`/slots` 占用者、组收件箱 `from` 统一用 `terminalId` / `MachineCode`；`SpawnWorkGroupInput.machine` 与 `/work-groups/devices/{machine}/check` 路径参数统一收口为 `MachineCodeSchema`；
  4. **无损 AI 出口清洗兜底（仅复用原语、不损数据、不碰问题协议结构）**：
     - 仅从 `apps/server/src/adapters/log-sanitizer.ts` 抽出**无损清洗原语**（密钥、Tailscale 域名、家目录、机器名，并把 §5.4 现查到的远端 `$HOME` 按字面登记进清洗表，不只靠通配），封装为独立的 AI 出口无损清洗函数：**递归处理全部叶子字符串，不限深度、不截断长度、不裁数组、不按键名丢字段**（`sanitizeLogString` / `sanitizeLogFields` 的 1024 字截断、4 层 `[max-depth]`、50 项数组上限、`OMITTED_LOG_KEYS` 仅保留给日志）；私钥原语在 AI 出口版中仅替换从 `-----BEGIN` 到对应 `-----END` 的私钥片段，不吞掉整条汇报；白名单视图里只装结构化标识编号的字段（`terminalId`、`machineCode`、`queueEntryId`、`role`、`model`）跳过机器名词元替换；
     - **精确覆盖范围**：覆盖工作组与名额的 11 个接口及 `GET /agents` 的全部响应与报错/告警出口（统一剥离原始 `stderr`/`stdout`）；**明确排除问题接口的协议结构**（`POST /questions`、`/questions/{id}/wait`、`/questions/{id}/cancel` 不经此清洗以免破坏 `claudeHookOutput` 与交办人长回答；`PendingQuestionSchema.machineLabel` 对 AI 视图直接置为 `null` 或 `MachineCode`）；
     - **取舍与边界说明**：机器名按词元替换在设备名碰巧为常见词时仍可能误改自由文本或分支名，因此配置校验在设备名短于 4 字或撞角色 ID/`machine_groups` 组名时输出一条告警；结构化字段主要靠白名单视图挡住、无损清洗作为最后兜底；防泄露目标是阻止真实机器名与路径经 orca 共享文档与接口输出跨设备扩散，叠加远端推送防泄露钩子拦截（不要求剥离远端进程自身正常运行的 `PATH`/`ORCA_TOKEN_FILE`）；真实机器名、实时负载与绝对路径仅在服务端内部与交办人专用接口（`exposeToAiCli: false`）里使用。
- **看板工单页展示**：扩展交办人专用 `IssueWorkGroup` / `IssueWorkGroupAgent`，在 `IssueDetailView.tsx` 展示成员选中短名、所在设备、生效模型/档位、可展开选号/选设备依据、当前排队原因与最近失败摘要（按需从 `QuotaService` 补齐交办人侧实时用量），双语词典写入 `packages/i18n`，遵守 `docs/ui-copy.md` 与移动端触屏要求。

---

### 4. 模型能力三档、只升不降、角色备选配置与旁活角色（#1009）

#### 4.1 模型能力三档配置与「最低模型档（`min_model_tier`）」只升不降

- **顶层模型能力分档表 `[model_tiers]`（严格按固定模型编号最长前缀匹配，不设程序级默认档口子）**：
  - 定义有序三档 `light < medium < strong`（轻 / 中 / 强）：
    - `[model_tiers]` 含三个必填字符串数组：`strong`、`medium`、`light`（仅放固定模型编号前缀，大小写不敏感，与现有 `resolveModelVendor` 统一采用**最长前缀优先**匹配；无模糊别名死规则；禁止空模式；若本机覆盖单档造成同一精确前缀同时出现在两个档位，配置校验直接报精确 `source:line`）；
    - 仓库默认表基线：`strong = ["claude-opus-", "gemini-4-carbon-", "gemini-carbon-", "gemini-app-carbon"]`、`medium = ["claude-sonnet-", "gemini-4-neon-", "gemini-neon-", "gemini-app-neon"]`、`light = ["claude-haiku-", "gemini-4-helium-", "gemini-helium-"]`（按家族前缀归档不区分代际，每周复盘校正时可按具体版本号前缀收紧或调整）；
    - **全量按固定模型编号判档（无 `default_model_tier`）**：所有角色（含 `mode = "gemini_app"`）照决定第 94 条⑤ 必填固定模型编号（如 `gemini-app-carbon` / `gemini-app-neon`），直接走 `resolveModelTier(model, modelTiers)` 判档；Gemini App 运行器启动前核对 App 当前模型档与角色声明的固定编号一致，不一致则停下报错。
- **角色「最低模型档」与只升不降硬校验**：
  - `RoleEntrySchema` 新增可选字段 `min_model_tier: "light" | "medium" | "strong"`（可通过 `extends` 继承，子角色可显式提高）。
  - **配置加载期全量硬校验**：在 `extends` 展开（及测试期 `ORCA_ROLE_*` 环境变量覆写）完成后，对每个声明了 `min_model_tier` 的角色，逐一解析其主配置及每条展开生效后的 `fallbacks` 候选对应的 `candidateTier`：若 `candidateTier === null` 或 `tierRank(candidateTier) < tierRank(role.min_model_tier)`，直接抛出 `OrchestrationConfigError` 并报精确 `source:line`；若违规备选经 `extends` 继承自父角色，报错同时写明「继承自 `<parentRoleId>`」及原始定义行号。
  - **运行期绝不自动降档**：整条候选链（均已通过 `>= min_model_tier` 校验）全部不可用时，绝不降到低于 `min_model_tier` 的模型，记入失败并上报「卡住了」。
- **与写代码队列及项目固定工人 AI 程序的边界（照决定第 117、118、120 条，细节归 #1138 另立 ADR，本篇只引用不重复定义）**：
  - 两种干法共用一条写代码队列（决定第 117 条）：排队干同时一个工人（AI 程序可选），并行干同时几个以配置上限为准（上限由程序每周按实测给建议值和理由、交办人定或授权对接定、程序不自己改，照决定第 120 条）；用 Gemini App 当工人时整台电脑一条队、一次只开一个对话，占满就在队里等，绝不自动切到收费命令行模型（决定第 118 条；第 102 条那两款不再适用）；工人的 AI 程序坏了，不管哪种干法都停下、标出来并告诉交办人（决定第 117 条）。本篇并行干命令行工人候选链只在额度、名额、设备忙这类可用性不足（以及起角色前单台设备未安装/裸探测失败按本设备不可起跳过）时切换，不拿来绕过工人运行期的程序故障；具体故障界定、本篇 `resource:*` 名额范围（含审/验/调研与写代码共用整机单对话）及队列细则均以 #1138 另立 ADR 为准。
- **仓库默认表角色策略基线（服务并行干命令行工人及审查、验收、调研角色；仅模型与结构，零账号短名、零真实设备名；1009-1 先沿用现行默认设备，1066-2 随命令行程序 `default_machine = "@dev"` 切换）**：
  - `worker`（并行干命令行基线，`min_model_tier = "light"`；不再配置 Gemini App 满/坏自动切 CLI 回退）：主配置 Helium（`agy`）→ 备选 Sonnet（先 `agy` 3p、再 `claude_code` 订阅）；
  - `worker_complex`（并行干命令行复杂单，`extends = "worker"`，`min_model_tier = "medium"`，移除 Helium 轻档）：主配置 Neon（`agy`）→ 备选 Sonnet（先 `agy` 3p、再 `claude_code` 订阅）；
  - `reviewer`（`min_model_tier = "medium"`，照决定第 128 条用 Opus，默认表不配 Sonnet 备选）：Gemini 写的单用 Opus（`claude_code` 订阅）；Claude 写的单（`when.peer_vendor_is = { role = "worker", vendor = "anthropic" }`）用 Gemini App（`gemini-app-carbon`）→ Neon（`agy`）；
  - `verifier`（`min_model_tier = "medium"`；**仓库默认表不给 Gemini 写的单分支配 Sonnet 备选，并配单测断言守住「默认表 Gemini 写单验收仅用 Opus」**）：Gemini 写的单走 Opus（`claude_code` 订阅）；Claude 写的单（`when.peer_vendor_is = { role = "worker", vendor = "anthropic" }`）用 Gemini App（`gemini-app-carbon`）→ Neon（`agy`）；
  - `lead` 与 `dispatcher`（`min_model_tier = "medium"`，`can_spawn_children = true` 锁定主控机 `m1`，照决定第 120 条）：Neon（`agy`）；
  - 调研旁活（`researcher`，`kind = "side"`，`min_model_tier = "strong"`，角色条目随 T5 #1011 落盘）：Gemini App（`gemini-app-carbon`）→ Opus 或 Carbon。
- **每周实测统计校正的边界**：花名册、终端标签与工单记录落盘每张单实际生效的 `aiProgram`、`model`、`modelTier`；每周统计「各审查模型放过后合入后修复单的多少」与各档表现的自动化报表另单实现，校正时仅改配置表即生效。

#### 4.2 角色有序备选配置（keyed table + `order`）、预写测试不同家先后与两轮求值

- 键表声明 `[roles.<id>.fallbacks.<fid>]`（支持局部覆写与 `remove = true`，每角色最多 16 条，正整数 `order` 严格升序不可重复）：
  - `when.peer_vendor_is = { role, vendor }`：校验 `role` 为未声明 `extends` 的根角色、`vendor` 合法；运行时**若花名册中已有属于该根角色的实际成员（含已结束成员），一律以实际成员的厂商为准**；仅当组内尚无该根角色任何实际成员时，才参考已锁定的 `plannedVendorByRootRole[role]`；
  - **允许覆盖字段白名单**：`invocation`、`ai_program`、`model`、`effort`、`account_alias`、`account_selection_strategy`、`allow_borrow_expiring`、`machine`。
  - **禁止覆盖字段**：`id`、`layer`、`kind`、`min_model_tier`、`heavy_workload`、`can_spawn_children`、`must_differ_vendor_from`、`escalate_questions_to_parent`、`tool_policy`、`max_concurrent_per_project`、`extends`、`fallbacks`。主控机固定角色的备选禁止设远端设备或 `@dev`；展开后 `mode = "gemini_app"` 多号或低于 `min_model_tier` 均报精确行号。
- **解决「验收先写测试、工人后起」的整组不同家先后（与两轮求值同口径的零资源预试算）**：
  - 花名册中**所有成员（含已结束的预写测试验收成员）均计入正反向不同家约束**（守住决定第 69、115、118 条）。
  - 当待起角色（例如预写测试验收）的 `must_differ_vendor_from` 或 `when.peer_vendor_is` 引用了根角色 `R`（如 `worker`），且组内尚无属于 `R` 的实际成员与 `plannedVendorByRootRole[R]` 时：
    1. 在 `withGroupSpawnLock` 内对目标工人角色执行一次**纯只读、零资源占用、严格复用两轮求值同一口径的预试算**：若服务端内部向预试算函数传入可选的固定工人 AI 程序参数（`plannedWorkerProgram`，仅属内部可选参数、不进入对外 `SpawnWorkGroupInputSchema`，供 1009-2 测试直接注入，后续由 #1138 从项目级产品设置读取填入），直接取该固定程序厂商；否则若并行干走角色候选链且调用方通过 `SpawnWorkGroupInput.plannedForRole` / `--planned-for-role` 指定分档如 `worker_complex` 则用该档，否则用根角色 `R`：
       - **先找第一轮**：按链序找第一条**现在就能起**的合规候选，取其厂商（例如并行干下 Helium 账号全部不可挑、Sonnet 在空闲开发设备上立即可起时，预试算直接锁定 `"anthropic"`）；
       - **再找第二轮**：仅当整条工人候选链现在都起不来时，才取第一条**暂缓**候选的厂商；
       - **全链无候选**：若连暂缓候选都没有，本次验收直接失败返回 `PLANNED_WORKER_UNAVAILABLE` 并写入 `recentSelectionFailures`；
    2. 本次验收以预试算出的 `plannedVendor` 作为 `R` 的厂商依据选择分支，并在提交花名册时写入 `plannedVendorByRootRole[R] = plannedVendor`。
    3. **时间差预期说明**：预写测试验收起来后，工人可能在几十分钟后才启动；届时若并行干下 Helium 不可起，因花名册中验收已落地为 Opus，工人仍严格遵守不同家约束，绝不绕过锁定改用同家 Sonnet：若 Helium 只是所在开发设备忙、断开或探测超时（暂缓），工人进异步 FIFO 队列等 Google 家候选；若 Helium 的号全部因额度不可挑，按决定第 115 条「角色写候选不写死，都没额度就停下报告」写入 `recentSelectionFailures` 并上报「卡住了」（属锁定整组不同家的正常预期结果）。
- **严格两轮求值（前置公共名额检查 + 非阻塞全链试跑 + 仅整链暂缓时入异步 FIFO 队列）**：
  1. **同组进程内互斥锁 `withGroupSpawnLock(groupId, fn)`**：整次包住同工作组内起终端、幂等去重、预试算、设备与账号挑选、远端 `fetch`、提交以及 **#1013 换号重起入口**全流程（首次远端无仓库时走 `repo_not_ready` 异步单飞入队不阻塞组锁；排队期间不持锁，出队复查时重新加锁）；
  2. **前置与设备无关的公共名额检查**：进入候选链之前先检查整项目共享的 `project:<projectId>` 与调用方公共 `slotScopes` 名额——首次调用时若名额已满直接硬停返回（绝不浪费远端 `fetch`），若未满但对应资源队列已有更早排队项在等则礼让暂缓；**若为排队项出队重跑时遇到 `project:*` 或 `slotScopes` 满，则不判失败，改为再次暂缓并保留原 `enqueuedAt` 与队首位置，防止先来排队项输给后到者**；
  3. **第一轮（非阻塞全链试跑）**：按 `[主配置, ...按 order 升序的 fallbacks]` 依次求值（跳过 `when` 未命中与纯内存严格不同家冲突 `same_vendor_conflict`）：
     - **按单台设备/单个资源粒度礼让**：对候选展开后的每台设备逐台判定——若该设备 `machine:<machineCode>` 队列或候选所需 `resource:*` / `project:<projectId>` / `slotScopes` / `repo:<machineCode>:<repoPathHash>` 队列中已有更早的排队项在等，则仅跳过/礼让该台设备或该资源，候选内其他无人排队的空闲设备照常尝试；仅当该候选的全部候选设备均被礼让或处于暂缓态，才将该候选记为「暂缓」；
     - 对每台未礼让且可准入的设备按设备负载升序严格执行 §5.4 的统一单设备顺序；
     - 遇到**暂时不可起**原因——① 无任何可准入设备（含被礼让），且至少一台候选设备属于第一类（忙/断开/探测超时：`machine_busy` / `machine_unreachable`）或被礼让；② 目标远端设备尚无仓库需后台首次单飞克隆（`repo_not_ready`，记资源键 `repo:<machineCode>:<repoPathHash>`）；③ 候选独占资源名额（`resource:*`）在全部通过预检的设备上均满或已有排队项（`slot_full`）——**本轮不阻塞**，记入 `deferredCandidates`（记录暂缓资源键与原因码），释放本候选已拿资源后继续尝试链上后续候选；
     - 遇到**硬停原因**（预写测试提交确实被篡改 `pretests_tampered`、权限拒绝、参数非法）立即中止整次调用，不切换也不入队；
     - 只要任一合规候选现在能起出，立即提交花名册并返回 `{ status: "spawned", deduplicated: false, ... }`。
  4. **第二轮（整条链无立即可起项时判入队或失败）**：
     - 若 `deferredCandidates` 非空：不降档、不硬塞忙机、不悄悄退主控机，把排队项登记到 `deferredCandidates` 对应的各资源 FIFO 队列中（共享同一 `enqueuedAt`），立即非阻塞返回 `{ status: "queued", deduplicated: false, queueEntryId, groupId, role, machineSelection }`；
     - 若 `deferredCandidates` 为空且全链因不同家冲突无解：按合并探测到的可用厂商集合（**仅按目标设备已安装且预检可用的 AI 程序厂商判定，不按实时额度有无扣减**）确认仅剩 1 家厂商时，按决定第 50 条③ 在同一候选顺序里找第一条满足「同家不同模型」且仍满足 `>= min_model_tier` 的候选（标 `degradedToSameVendor = true`）；两家以上（含另一家仅因额度耗尽不可挑）绝不静默降为同家，照决定第 115 条写入 `recentSelectionFailures` 并上报「卡住了」；
     - 其余情况写入 `recentSelectionFailures` 并返回结构化失败供上级上报「卡住了」。
  5. **实际生效配置写回**：终端标签（`orca.provider`、`orca.model`、`orca.effort`、`orca.account`、`orca.heavy`、`orca.spawn_key`）与花名册成员记录一律写入实际生效值（含 `modelTier`、`rootRoleId`、`machineCode`、`fallbackSelection`）。

#### 4.3 角色分档：`extends` 静态继承 + `min_model_tier` + 独立角色 ID

- 四步展开顺序：① 默认表与本机覆盖逐层合并 → ② `extends` DFS 环检测与父角色存在性校验（精确 `source:line`）→ ③ 自顶向下展开继承（`fallbacks` 按 `<fid>` 键表合并、禁改 `kind`）→ ④ 仅测试期套用 `ORCA_ROLE_<ROLE>_*` 环境变量（照决定第 119 条，日常运行期不以环境变量改配置；测试期仅改主配置、不传子角色、不改 `fallbacks`），最后统一执行 `min_model_tier` 只升不降硬校验（继承自父角色的违规备选报错注明 `inherited from <parentRoleId>` 及原始行号）与 `liaison` 对接号禁借校验。
- 花名册内部 `pinnedTables.roles` 锁定展开后的最终角色表（保留 `rootRoleId`；向 AI CLI 返回时经 §3.7 白名单视图裁剪）；项目并发名额沿用 `project:<projectId>`。

#### 4.4 旁活角色格式约束（为 T5 #1011 预留）

- `RoleEntrySchema` 可选字段 `kind: "work_group" | "side"`（默认 `"work_group"`）：`kind = "side"` 强制 `layer = 1`、`can_spawn_children = false`、禁经 `extends` 改 `kind`、禁作 `workflow.*.owner_role`、`workGroups.spawn` 拒绝启动（`INVALID_INPUT`）。

---

### 5. 默认开发设备（`@dev`）、按设备负载调度与异步 FIFO 排队（#1066）

#### 5.1 默认开发设备兜底（`default_machine = "@dev"`）、`[machine_groups]` 与准入豁免

- **命令行 AI 程序默认指向 `@dev`（1066-1b 放开 schema 接受 `@dev`，1066-2 切默认表）**：
  - `ai_programs.*.default_machine` 类型在 1066-1b 扩展接受 `"@dev"`；1066-2 将仓库默认表 `orchestration-tables.toml` 中命令行类 AI 程序（`claude_code`、`agy`、`codex`）的 `default_machine` 改为 `"@dev"`，`gemini_app` 保持 `"m1"`；
  - 凡满足 `isMasterPinnedRole(role)`（`liaison` 或 `can_spawn_children = true`）的角色由代码强制锁定 `"m1"`（含其备选，不得配 `@dev` 或远端设备，报精确行号）；
  - 其余任何角色（含本机新增角色、后续旁活角色；AI 程序为 `gemini_app` 的候选除外，它默认在 `m1`）**只要不显式标明 `machine = "m1"`（如 iOS 模拟器、主控机系统服务测试），默认一律落到 `@dev`**；把命令行程序的 `default_machine` 改回 `"m1"` 即是 #1066 验收的直接埋错开关（默认表断言 + 端到端必红）。
- **顶层设备组 `[machine_groups]` 与严禁混排退回主控机**：
  - 零配置默认表不写任何真实设备名（决定第 107 条）；本机覆盖可声明 `[machine_groups] dev = ["<设备名或核心ID>", ...]`（非空、最多 16 项、不可重复）；未配 `dev`（单机安装）时 `@dev` 显式解析为 `["m1"]`（单机自身配置，非运行时回退）；
  - **严禁 `dev` 包含主控机（两层校验）**：配置加载期禁止字面 `"m1"`，连上 `herdr-core` 拿到设备注册表与 `localCoreId` 后再按设备编号校验 `dev` 列表元素绝不映射到 `m1`（拦截本机真实机器名与 `localCoreId`）；`dev` 中未在 `herdr-core` 注册过的未知设备名归为第二类「永久不可用」并在看板提醒交办人，不白等 120 分钟；
  - **禁止单数组混排 `m1` 与 `@dev`/远端设备**：角色 `machine` 单字段支持单字符串或有序数组（最多 16 项、不可重复），配置校验**硬禁止**在同一数组中同时出现 `"m1"` 与远端设备或 `"@dev"`（报精确行号），杜绝开发设备忙时按负载挑回主控机的后门；
  - 可选按设备覆盖重活上限：`[machine_limits.<machineKey>] max_heavy_tasks = <非负整数>`（`0` 表示不按重活数硬拦）。
- **调用方显式 `input.machine`（`MachineCodeSchema`）校验**：
  - `SpawnWorkGroupInput.machine` 统一收口为 `MachineCodeSchema`；显式传入时，对应设备必须位于该角色（或其生效备选之一）展开后的候选设备集合内，否则报 `INVALID_INPUT`；通过后仅在该设备走准入与排队。
- **重活标识 `heavy_workload` 与准入豁免（零硬编码角色名）**：
  - 按生效后的 `(role.toolPolicy, program.mode)` 推导（可由角色表显式 `heavy_workload = true/false` 覆盖）：`program.mode === "gemini_app"` 默认 `false`；`program.mode === "cli"` 且 `role.toolPolicy === "worker" || role.toolPolicy === "verifier"` 默认 `true`；其余默认 `false`（代码仅认 `LIAISON_ROLE_ID` 与 `TOOL_POLICIES`，决定第 94 条②）；
  - **两类明确豁免单核 CPU 负载与重活数准入拦截**：
    1. `isMasterPinnedRole(role) && effectiveHeavyWorkload === false`（主控机控制面轻活）：不进设备排队，极端 `memoryPressure === "critical"` 仅打告警日志仍放行以保控制面可操作；
    2. `program.mode === "gemini_app"`（主控机桌面 App 候选，`effectiveHeavyWorkload === false`）：只受 Gemini App 独占名额（`resource:*`）与安全预检控制，不受主控机单核 CPU 负载拦截，确保主控机上负责写代码（排队干，照决定第 118、120 条）或审/验/调研的 Gemini App 对话不被主控机其他进程 CPU 负载误拦。
- **与决定第 120 条对齐（1066-2 切默认表后生效）**：排队干时负责人（`lead` 锁 `m1`）和 Gemini App（`default_machine = "m1"`）用的代码放在主控机（Mac）上，改完推到 GitHub，审查、验收与跑测试（命令行程序 `default_machine = "@dev"`）在远端开发机拉下来做（1009-1 到 1066-2 过渡期命令行程序暂仍沿用 `m1`）。

#### 5.2 跨平台轻量负载探测（`MachineLoadService`）

- 本机直读 Node `os.loadavg()` / `os.cpus().length` + 平台内存探针；远端经 `herdr-core` `execOnMachine` 执行**单条固定无外部拼接参数的只读 `sh -c` 脚本**（先判 `uname -s` 再分支）：
  - **macOS（已实机核实）**：`sysctl -n vm.loadavg`、`sysctl -n hw.ncpu`、`sysctl -n kern.memorystatus_level`（原生可用内存百分比，不手拼 `vm_stat`）、`sysctl -n kern.memorystatus_vm_pressure_level`（`1` → `normal`、`2` → `warn`、`4` → `critical`）；
  - **Linux**：`/proc/loadavg` 第一列、`nproc`、`/proc/meminfo` 的 `MemAvailable / MemTotal * 100`（严禁 `MemFree`）；若 `/proc/pressure/memory` 存在，按固定基线 `some avg10 >= 20` 判 `warn`、`some avg10 >= 50 || full avg10 >= 10` 判 `critical`，并与 `availableMemoryPct < limits.machineMinAvailableMemPct` 取严；
  - **缓存、单飞与超时**：每台设备 `10` 秒 TTL 缓存 + 单飞去重，硬超时 `3` 秒；**终端结束事件触发的队列复查传 `bypassCache: true`，定时复查在缓存未过期时复用缓存**；探测超时按「忙（`machine_busy`）」归入第一类可排队；离线为 `machine_unreachable`，同样归入第一类可排队。

#### 5.3 准入过滤、跨组原子占坑、按资源分队的异步 FIFO 排队、持久事件与重启恢复

- **设备有效重活数、自适应上限与跨组原子占坑 `inFlightMachineSpawns`**：
  - 单台设备有效重活上限：若本机配置了 `[machine_limits.<key>].max_heavy_tasks` 取该值（`0` 不限）；否则当 `limits.machineCoresPerHeavyTask === 0` 时不限，否则 `Math.max(1, Math.floor(cpuCores / limits.machineCoresPerHeavyTask))`（默认每 4 核 1 个，显式分支无除以零）；
  - `effectiveHeavyTaskLoad` = 当前有效快照 `S`（年龄不超过 `30` 秒）中该设备上 `state === "live"` 且 `labels["orca.heavy"] === "1"` 的终端 ∪ 按快照 `S` 过滤后的内存 `inFlightMachineSpawns` 占坑条目（按 `terminalAddress` 去重；已绑定条目按 §3.4 相同的按快照过滤 + `180` 秒物理回收/终端结束提前回收不变式，未绑定条目兜底时长 `15` 分钟并随七步推进续期——大于单台设备任一步硬超时（最长 `fetch` 300 秒）且每步续期，不会提前回收）；
  - **跨组原子占坑时点**：在选定某台可准入空闲设备后、执行任何 `await` 之前（先确保快照 `S` 年龄 `<= 30` 秒），在**同一个无 `await` 的同步临界段** `checkAndReserveMachineSlot` 中判定 `effectiveHeavyTaskLoad < maxHeavyTasks` 并写入 `inFlightMachineSpawns`（仅 `effectiveHeavyWorkload === true` 占坑）；后续在该设备任一步失败或换设备时立即在 `finally` 释放。
- **准入过滤与排序纯函数 `rankCandidateMachines(input)`**（置于 `packages/contract/src/work-groups/machine-selection.ts`）：
  - 第一类（暂缓可排队）：`machine_unreachable`、`machine_busy`（探测超时、单核负载超线、内存压力 `warn`/`critical`、可用内存低于线、或重活达上限）；第二类（本设备永久不可起）：未注册未知设备名、预检不过、缺程序/模型/绑定；
  - 可准入设备排序键（升序）：`(effectiveHeavyTaskLoad, loadPerCore, memoryPressureRank, configMachineOrder, machineCode)`（把负载排序方向反过来时，单测与端到端埋错必红）。
- **异步 FIFO 排队对外契约、持久未读事件、按资源分队与重启恢复**：
  1. **判别联合返回、带 `groupId` 的无碰撞幂等键与定长 `orca.spawn_key`**：
     - `SpawnWorkGroupOutputSchema` 改为按 `status: "spawned" | "queued"` 区分的判别联合，**两个分支均带 `deduplicated: boolean`**；入队时立即非阻塞返回 `{ status: "queued", deduplicated, queueEntryId, groupId, role, machineSelection }`；
     - `SpawnWorkGroupInputSchema` 与薄命令行新增可选 `idempotencyKey`（`--idempotency-key`）与 `plannedForRole`（`--planned-for-role`）；未传 `idempotencyKey` 时，若传了 `name` 则按 `(role, name)` 推导，否则对**规范化后的完整请求输入**（`role`、`ticket`、`workflowNode`、`prompt`、`worktree`、`pretests`、`slotScopes`、`plannedForRole`、`machine`）计算确定性摘要——输入完全相同才判重试，任一项不同即为新请求；
     - **跨组隔离的定长 `orca.spawn_key`**：上述三种来源（显式 `idempotencyKey`、`name` 或完整输入摘要）**一律对 `${groupId}\0${key}` 取 `sha256` 前 32 位十六进制作为终端标签 `orca.spawn_key`**（不超过 120 字标签上限，且天然按工作组隔离）；
     - 去重校验在 `withGroupSpawnLock` 内执行，**仅对 `queued` 和活跃中的 `spawned` 去重**（返回同一结果并置 `deduplicated: true`）；`failed` / `cancelled` 后同一键允许重新起；单工作组 `queuedSpawns` 设条数上限 `16` 条**且序列化总字节上限 `512 KiB`**（保护中文交代下 1 MiB `doc.set` 上限）。
  2. **持久未读排队事件与调用方游标确认（彻底杜绝不在 `wait` 中时丢事件）**：
     - 排队状态变化事件（`spawned` / `failed` / `cancelled`）持久化写入花名册 `owg-<groupId>` 的 `pendingQueueEvents`（带单调递增 `seq`、`queueEntryId`、`role`、`status`、`terminalId?`、`machine?`、`reason?`），并与移除 `queuedSpawns` 项及写入新成员记录在**同一次 CAS 中原子落盘**；同时维护 `deliveredQueueEventSeq` 游标；
     - **明确采用调用方确认游标**：`POST /work-groups/{groupId}/wait` 进入时先登记实时唤醒监听，再查询 `seq > deliveredQueueEventSeq` 的未送达事件，有则立即返回 `queueEvents[]`（含本批最大 `seq`）；下次 `wait` 传入 `ackQueueEventSeq`（薄命令行照汇报 `seq` 持久化于本地状态）时服务端推进 `deliveredQueueEventSeq` 并裁剪已确认旧事件仅保留最近 32 条防花名册膨胀；服务重启后未确认事件自然留底，下次 `wait` 立即重放，彻底不丢 `failed: queue_timeout` 或 `cancelled`。
  3. **按资源分队 + 便宜预判 + 确定性 try-lock 调度循环**：
     - 队列按被争抢的资源键分队（`machine:<machineCode>`、`resource:*`、`project:<projectId>`、`slotScopes` 以及 `repo:<machineCode>:<repoPathHash>`），一个排队项可同时挂在其暂缓候选对应的多条资源队列下（共享同一 `enqueuedAt`），仅在同一资源内部保 FIFO；
     - 单一调度循环监听终端结束事件（绕过负载缓存）、后台单飞 `clone` 完成事件与 `limits.machineBusyPollIntervalSeconds`（默认 `10` 秒）定时复查；
     - **出队前先做便宜准入预判**：用纯函数基于缓存负载、单飞 `clone` 状态与名额状态判断该队列队首至少有一条关联资源当前可准入，满足时才进组锁整条重跑（避免每 10 秒空跑远端 `fetch` 与核对）；
     - **确定性调度锁策略（按组非阻塞 try-lock）**：若某资源队列队首所在的组正持锁，本轮跳过该资源队列并保留其队首位置（**绝不越过队首给同一资源队列的下一项放行，严格守住资源内 FIFO**），继续处理其他不相干资源队列；与 §4.2 第 1 步一致，组锁整次持有（含判定、挑号、核对、增量 `fetch`、建工作目录与提交），仅不再包含首次 `clone`；
     - **排队期间零持有**（不持名额、账号保留、设备占坑、预备凭证、暂存目录、工作目录）；出队拿到 `withGroupSpawnLock` 后，先核对工作组仍在活跃（组已解散则作废移除；若负责人已通过 #1013 换号重起，则改挂花名册当前的 `leadTerminalId` 为父终端而不作废排队项），并检查现读快照是否已有**同时满足 `labels["group"] === groupId` 且 `labels["orca.spawn_key"] === spawnKey`** 的存活终端（防止出队中途崩溃重启重复起，且严禁误认其他工作组终端，有则直接补写花名册完成放行），否则从「重读最新花名册 → 重判 `when.peer_vendor_is` 与正反向不同家 → 从候选链第 1 条整条重跑（重新起算 90 秒核对预算）」完整执行；再次暂缓（含遇 `project:*` / `slotScopes` 满）时保留原 `enqueuedAt` 与队首位置。
  4. **持久化与服务重启恢复**：排队项及重跑所需完整输入（含角色调用方上下文）持久化于花名册内部 `queuedSpawns`（经 §3.7 白名单视图对 AI CLI 隐藏）；**服务重启时自动读取所有活跃工作组的 `queuedSpawns`，按 `enqueuedAt` 升序重建内存资源队列恢复调度**（停机期间已超硬上限的直接原子标 `failed: queue_timeout` 并写入 `pendingQueueEvents`；对重建出的 `repo:*` 队列项，因重启后单飞表为空、无进行中克隆，便宜预判直接视为可重跑，由重跑重新检查仓库并按需发起单飞克隆）。
  5. **分级超时**：超过 `limits.machineQueueWarnMinutes`（默认 `15` 分钟）经现有看板提醒引擎向交办人发一次提醒（继续排队）；超过 `limits.machineQueueMaxWaitMinutes`（默认 `120` 分钟）取消排队、写入 `recentSelectionFailures` 与 `pendingQueueEvents`，由 `wait` 送达上级上报「卡住了」。

#### 5.4 远端工作目录与预写测试路径契约、统一单设备执行顺序与防泄露闭环

- **工作目录与预写测试输入均改为设备无关，约定路径与拼接规则放配置 `[remote_paths]`**：
  - `SpawnWorkGroupWorktreeInputSchema`（`projectId`/`originUrl`、`branch`、`base`）与 `SpawnWorkGroupPretestsInputSchema`（`pretestsCommit`、`headCommit`）均不要求调用方预传绝对路径；若调用方显式传 `repoPath` / `worktreePath`，**必须同时显式传 `machine`（`MachineCodeSchema`）**，否则报 `INVALID_INPUT`；
  - **主控机与远端路径分工**：目标设备为主控机 `m1` 时沿用项目已登记的本机仓库路径，不在主控机重复 clone；`[remote_paths]` 仅用于远端设备，仓库默认表声明相对远端 `$HOME` 的 `repo_root` 与 `worktree_root`（决定第 107 条，配置校验硬拒绝绝对路径与 `..`，本机可覆盖；本篇暂不引入 `projects.<id>.machines.*`）；服务端挑定远端目标设备后，经 `herdr-core` `execOnMachine` 跑 `["sh", "-c", "printf %s \"$HOME\""]` 现查远端 `$HOME`（同时登记进 §3.7 无损清洗表）并按统一规则拼接：
    - 仓库路径：`<HOME>/<repo_root>/<owner>/<repo>`（由规范化 `originUrl` 推导，避免同名仓库撞车）；
    - 工作目录路径：`<HOME>/<worktree_root>/<groupId>/<sanitized-branch>-<branchHash8>`（附分支名短哈希后缀，杜绝 `feat/a-b` 与 `feat/a/b` 碰撞）；
  - 解析结果仅留服务端内部文档与交办人专用接口，经 §3.7 白名单视图对 AI CLI 完全隐藏。
- **统一单台设备尝试顺序（所有设备级步骤受硬超时保护，首次远端无仓库走异步单飞 `clone`）**：
  1. 若快照年龄 `> 30` 秒先重取快照；在同步临界段 `checkAndReserveMachineSlot`（零 `await` 占设备重活坑）；
  2. 设备安全预检（单台不过记原因跳过并看板提醒，全部候选设备不过才硬停）；
  3. 解析目标设备仓库与工作目录路径（远端按需现查 `$HOME` 并登记进无损清洗表）；
  4. 检查目标设备仓库是否就绪（**先查 `(machineCode, repoPath)` 后台单飞克隆表**）：
     - **单飞表中已有进行中克隆，或目标远端正式路径尚无仓库（需首次 `clone`）**：绝不在本请求内同步阻塞，也不把半截目录误判为已有仓库；立即释放该台设备占坑，将该候选记暂缓原因 `repo_not_ready`（资源键 `repo:<machineCode>:<repoPathHash>`）并挂到该次单飞克隆上。若尚未启动克隆，后台按 `(machineCode, repoPath)` 启动**单飞异步 `clone`**：**先克隆到同一父目录下的临时目录（如 `.cloning-<tmpId>`），克隆成功后原子 `mv` 改名到正式路径**（确保「正式路径存在 ≡ 克隆完整」，被杀或重启残留的临时目录绝不会被误判为已有仓库；沿用 `CLONE_EXEC_TIMEOUT_SECONDS` = 600s + 临时终端兜底最坏 40 分钟）。克隆完成后唤醒调度循环出队重跑；克隆失败仅标记挂在该次克隆上的排队项跳过该设备（后续新请求仍可重新发起克隆），并清理临时目录；
     - **单飞表无进行中克隆且正式路径已存在**：在组锁内执行增量 `fetch`（硬超时 `FETCH_TIMEOUT_SECONDS` = 300s；预写测试提交必须已推到 `origin`；拉取超时或失败按单设备问题跳过）；
  5. 若传入 `pretests`，在目标设备上核对 `pretests_unchanged`（**仅当提交存在且确实被篡改时整次硬停**；拉不到提交按单设备同步失败跳过）；
  6. 候选独占资源名额（`resource:*`）→ 若快照年龄 `> 30` 秒先重取快照再按该设备映射挑号（`rankAccountCandidates`）→ 逐号模型核对（90 秒预算）；
  7. `work-group-worktree.ts` 建独立 worktree（确保远端 `git config core.hooksPath .githooks` 与防泄露推送替身生效）→ stage 资产并启动终端（标签写入 `orca.spawn_key`）→ 回填 `bind(terminalAddress)` 并原子写花名册（上述任一步失败在 `finally` 释放设备占坑、账号保留与独占名额）。
- 远端工人独立完成装依赖、跑测试与推分支（推送带私人词照样被拦）；看板经现行 `session-locator-remote.ts` / `remote-file-slice-reader.ts` 实时读取远端对话。

#### 5.5 看板设备负载与派活展示

- 新增/扩展交办人专用设备状态只读接口（`exposeToAiCli: false`），展示每台设备的 `MachineCode`、真实机器名（仅交办人可见）、连通状态、1 分钟负载、核数、`load/core`、可用内存占比与压力等级、当前重活数/上限、准入状态（空闲/忙/断开）、当前排队数及原因、以及派到该设备上的角色与工作组列表；双语词典写入 `packages/i18n`，遵守 `docs/ui-copy.md` 与移动端触屏要求。
- **落地时改口（#1257，以本条为准）**：接口是 `GET /machine-overview`，状态分忙、空闲、查不到（断开算查不到）。重活数和上限不带（[ADR 0033](0033-coding-queue-and-orchestration-settings.md) 已不按它拦）；排队数和原因这一步不带，归 #1066 的排队那块；角色和工作组不由接口给，看板页面从已有快照按设备归拢。

---

### 6. `[limits]` 可调阈值总表（对齐 #1028 验收口径）

- 沿用 #1028（PR #1038）做法：`OrchestrationLimitsSchema` 保留 `.default()` 与 `DEFAULT_ORCHESTRATION_LIMITS`；`loadOrchestrationConfig()` 核对仓库默认表 `orchestration-tables.toml` 的 `[limits]` 写全所有已知键（缺项报默认表精确 `source:line`）；一致性单测断言默认表解析结果与 `DEFAULT_ORCHESTRATION_LIMITS` 逐字段相等。
- 在 `packages/contract/src/config/workflow.ts`（守住 `packages/contract/src/config/` 12 非测试 + 12 测试共 24 文件总数上限［该上限后来已去掉，见 decisions 第 182 条；此处保留作当时背景］；1009-1 与 1066-1b 新增配置单测写进既有测试文件或 `packages/contract/src/testing/` / `packages/host-runtime/src/config/`）、常量与默认表三处分阶段追加 11 个实际使用的阈值键：
  - **账号挑号 5 键（1008-2）**：
    - `account_quota_cap_pct`：整数 `1..100`，默认 `100`；
    - `five_hour_quota_cap_pct`：整数 `1..100`，默认 `90`；
    - `burn_before_reset_hours`：整数 `0..168`，默认 `12`；
    - `borrow_min_remaining_pct`：整数 `1..100`，默认 `10`；
    - `quota_max_stale_seconds`：整数 `60..86400`，默认 `1800`。
  - **设备调度与排队 6 键（1066-1b）**：
    - `machine_max_load_per_core`：浮点数 `0.1..10.0`，默认 `1.5`；
    - `machine_min_available_mem_pct`：整数 `1..90`，默认 `15`；
    - `machine_cores_per_heavy_task`：整数 `0..64`，默认 `4`（`0` 显式分支为不按重活数硬拦；单机可经 `[machine_limits.<key>].max_heavy_tasks` 覆盖）；
    - `machine_busy_poll_interval_seconds`：整数 `2..120`，默认 `10`；
    - `machine_queue_warn_minutes`：整数 `1..240`，默认 `15`；
    - `machine_queue_max_wait_minutes`：整数 `5..1440`，默认 `120`。

## 考虑过的做法

### 1. 挑号排序放在 orca-board 还是交给外部换号工具（`agy-swap` / `cswap`）

- **做法 A：由 `agy-swap run --strategy` 或 `cswap` 内部选号** — 不选：看不到跨设备活跃负载与内存占坑，无法实现双向借号与对接号禁借，无法起进程前核对固定模型编号与记录花名册依据。
- **做法 B：orca-board 基于共享缓存与活跃负载执行纯函数挑号与逐号核对，外部工具仅做凭据隔离与 `--no-failover` 单号包装（选这个）**。

### 2. 账号映射表：两张表兜底 vs 单一权威表

- **做法 A：两张表并存按先后兜底** — 不选：两张表漂移会导致起角色与额度页认号不一致。
- **做法 B：确立 `[[account_bindings]]` 为权威表，统一 `m1 ≡ localCoreId`，过渡期只比纯正整数且不回显 `account_ref` 原值（选这个）**。

### 3. 额度读不出时的策略：直接跳过 vs 保留并在同负载下排后

- **做法 A：查不到单号额度或 429 一律跳过，或永远排在已知号后不看负载** — 不选：会永久卡死远端专属号与 429 期间健康号，或让并发全挤到已知号上。
- **做法 B：区分「不可挑」「已重置」「额度未知」，先比负载再比已知/未知，过旧但已达上限未重置仍跳过（选这个）**。

### 4. 挑号排序指标：「最早重置时间」vs「剩余额度 ÷ 离清零小时数」

- **做法 A：单纯按 7 天最早重置时间升序、未开跑排最后** — 不选：会继续榨干「余量极少、离清零还很久」的已开跑号，无法反映单位时间内的真实浪费风险。
- **做法 B：按「剩余额度 ÷ 离清零小时数」量化整数比值最大化（未开跑/已重置按 168h，极小分母夹紧至 1 分钟，同一瓶颈窗口取值，`windowScaleRank` 隔离纯 5 小时池），叠加 5 小时快满过滤线 `five_hour_quota_cap_pct`（选这个；显式改写 #1008 原「没开始倒计时的排后」口径）**。

### 5. 模型能力分档的表达：「角色写死模型 / 程序级默认档」vs「`[model_tiers]` 固定编号最长前缀 + `min_model_tier` 只升不降」

- **做法 A：角色写死模型、或允许用程序级默认档给未知模型兜底** — 不选：换模型或周度校正要改代码发版；程序默认档会给拼写错或低档模式留静默降档口子。
- **做法 B：顶层 `[model_tiers]` 按固定模型编号最长前缀分三档，角色声明 `min_model_tier` 与候选链，加载期全量硬校验防降档，全不可用停下报告（选这个）**。

### 6. 验收先写测试、工人后起的「不同家」先后：各自看现状 vs 同口径预试算锁定工人厂商

- **做法 A：验收起时只看花名册现状，或预试算取「第一条可起或可排队」的候选** — 不选：前者会把并行干默认链尾部的 Sonnet 锁死；后者在第一候选只能排队时仍锁定它的厂商，同样让自动切到下一候选落空。
- **做法 B：花名册含已结束成员均计入不同家；验收先起时用两轮求值同一口径对工人链做零资源预试算（先找现在能起的，再找暂缓的，全无则直接报错），锁定预期工人厂商写入花名册并据此选验收分支（选这个）**。

### 7. 备选求值与排队关系：「同步阻塞 / 纯内存事件」vs「两轮非阻塞求值 + 按资源分队异步 FIFO 队列 + 持久未读事件」

- **做法 A：单次调用同步轮询 600 秒、全局单队列堵死新请求、或仅发内存唤醒事件不留底** — 不选：触发 AI CLI 命令超时重跑、堵死空闲开发设备、负责人不在 `wait` 里时静默丢失超时/取消事件、重启丢失排队态。
- **做法 B：两轮非阻塞求值 + 按资源键分队的后台异步 FIFO 队列，判别联合立即返回 `queued`、语义化幂等键与 `orca.spawn_key` 防重复、持久 `pendingQueueEvents` + 游标确认保证 `wait` 零丢事件、按快照过滤占坑 + 30s 快照年龄上限 + 180s 物理回收杜绝三组并发超额、持久化并在重启后自动重建队列（选这个）**。

### 8. 是否默认注入 `--require-session`

- **做法 A：一律默认附加 `--require-session`** — 不选：实测会把当前默认登录号永久锁死在池外。
- **做法 B：默认不加，仅交办人显式配置时按本机 `active` 跳过（选这个）**。

### 9. 角色分档与备选格式：独立角色 + `extends` + keyed table `fallbacks`

- 采用独立角色 ID + 四步 `extends` 继承（先合并 → 环检测 → 展开 → 测试期环境变量 → 统一 `min_model_tier` 校验）与 `[roles.<id>.fallbacks.<fid>]` 键表局部覆写，避免数组整块抄写与正交维度膨胀。

### 10. 挑号/选设备依据与 AI CLI 三道防泄露防线

- 从源头环境变量（`ORCA_MACHINE` 改 `MachineCode`、薄命令行 `from`/`holder` 改 `terminalId`）、白名单 `WorkGroupRosterAiViewSchema`（裁剪 `pinnedTables`、`stagedDir`、`address` 与绝对路径）到出口统一 `log-sanitizer` 清洗三道把关，主展于交办人专用工单页与设备页。

### 11. 默认开发设备表达与挑设备策略：混排主控机硬塞 vs 命令行程序 `default_machine = "@dev"` 绝不悄悄退主控机

- **做法 A：命令行程序默认 `m1`，或在单数组里把 `m1` 与开发设备混排按负载挑** — 不选：未标设备的角色和忙/断开时的开发任务会悄悄落回主控机，违背 #1066。
- **做法 B：命令行程序 `default_machine = "@dev"`（单机未配 `dev` 时显式解析为 `["m1"]`，配了之后绝不含 `m1` 且禁止单数组混排 `m1` 与 `@dev`/远端），开发设备忙/断开/探测超时均进入异步排队不退主控机；多台开发设备间按重活数、单核负载与内存压力准入打散（选这个）**。

### 12. 负责人（`lead`）要不要也放到开发设备上（回答 #1066 要做 1）

- **做法 A：连同 `lead` 与 `dispatcher` 一起搬到开发设备** — 不选：① 结合开发期实测（多组并行 Vitest 曾把 18 核主控机负载拉到 350）与我方判断，高负载主要来自工人与验收的测试、编译与无头浏览器进程，负责人与调度仅为纯协调轻活，搬走省不了实质负载；② 负责人具备 `can_spawn_children = true` 且须回连主控机后台，搬到远端会引入跨设备父子终端层级、远端网络回连与受限凭证暴露面扩大，且远端断开时整个工作组失联。
- **做法 B：现阶段将命令行工人、验收、审查、调研等常规开发角色默认放到 `@dev`（Gemini App 对话照 §5.1 与决定第 120 条留在 `m1`），满足 `isMasterPinnedRole(role) && effectiveHeavyWorkload === false` 的控制面轻活暂留主控机且不受 CPU/重活准入拦截（选这个）** — 把绝大部分重负载卸到开发设备，同时保持编排控制面简单稳固；若未来轻活控制面本身成为主控机瓶颈，再单开 ADR 放开跨设备 `can_spawn_children`。

### 13. 挑设备与挑号的耦合顺序：先挑空闲设备再按该设备账号映射挑号

- **做法 A：先全局挑定账号再找设备** — 不选：可能把活引向过载设备，且忽视同一账号短名在不同设备上编号和模型可用性不同。
- **做法 B：先在空闲设备中按负载排序，再逐台按该设备账号映射挑号并核对模型（选这个）** — 守住硬件稳定底线，无缝兼容跨设备异构账号编号。

## 后果与增量拆单规划

- **仓内文件上限、前置门禁与邻单先后**（目录文件数上限后来已去掉，见 decisions 第 182 条；以下计数背景保留作历史）：
  - `packages/contract/src/config/` 含 #1028 后已达 24 文件总数上限（12 非测试 + 12 测试；该上限后来已去掉，见 decisions 第 182 条），本篇不在该目录新建任何文件：配置契约改既有 `roles.ts`、`ai-programs.ts`、`account-bindings.ts`、`workflow.ts`，新增配置单测写进既有测试文件或 `packages/contract/src/testing/` / `packages/host-runtime/src/config/`；挑号与挑设备纯函数分放 `packages/contract/src/work-groups/account-selection.ts` 与 `machine-selection.ts`。
- **合入门禁与先后顺序**：
    - **小单 0（#1044，ADR 0032 定稿，PR #1055）**：已回填正式决定第 112、115、117–120 条并照对接拍板完成与决定第 117–120 条对齐；经另一家模型盲审通过且 CI 全绿后即可合入主干；后续落地 1008-2 时同步更新 #1008 验收文字；
    - **与邻单现状及先后**：#1017、#1028（PR #1038）、#1029、#1130 已合入，#1096 提速改动与 ADR 0031 已合入生效（决定第 116 条临时限流已撤，#1096 开着等满 50 次合并检查再核）；#1045（1008-1，PR #1079 在合并队列中）与 #1099（1066-1a，PR #1137 CI 全绿待判单）之后，依次推进 **1008-2 → 1008-3 → 1009-1 → 1009-2 → 1066-1b → 1066-2 → #1138（写代码队列、项目级编排设置、配置修改命令与正式运行收口 `ORCA_ROLE_*` 环境变量另立 ADR）**；#1013 子单 3 排在 1008-2 之后并替换删除 #1029 的 `selectAlternateLeadAccount`。
- **增量拆单清单**：
  - **小单 0（#1044，ADR 0032 定稿）**：落地 `docs/adr/0032-role-account-pool-and-fallback-config.md`。
  - **#1008（账号池与按额度/负载挑号）**：
    - **1008-1（#1045，PR #1079 在合并队列中）**：统一账号映射与 `m1 ≡ localCoreId`、账号池多态、`agy_swap` 强制 `--no-failover` 与防 `--strategy` 缩写、`limitedPools`/`quarantined` 防泄露解析、基础纯函数挑号与无百分比 `AccountSelectionRecord`。
    - **1008-2（挑号比值升级、5h 线与对接全口径禁借、服务端起角色接通与端到端验证）**：同步更新 #1008 验收文字（以决定第 115 条「剩余额度÷离清零小时数」替代原「没开始倒计时的排后」口径）；升级 `rankAccountCandidates` 为同一瓶颈窗口的量化整数 `burnRateScore` 排序（覆盖未开跑满额、已开跑长周期残血、已开跑快清零三组边界与反序埋错必红）、加 `five_hour_quota_cap_pct`（`five_hour_quota_high`）与对接号全口径禁借、花名册原因码宽容读取、在 `workflow.ts` 追加账号 5 键 `[limits]` 与默认表完整性核对；`WorkGroupService` 注入 `QuotaService`、`withGroupSpawnLock`、限时 30s 复用快照与按快照过滤+180s 回收的通用保留句柄、`createTargetModelChecker`（剥离 stderr、设备级 vs 单号错误、90s 预算）、无百分比记录写花名册、替换删除 #1029 的 `selectAlternateLeadAccount`。
    - **1008-3（工单详情页工作组区展示与切换后清理旧脚本）**：`IssueDetailView.tsx` 双语展示成员选号依据与失败摘要（电脑鼠标 + iPhone 触屏验证）；切换验证后清理旧挑号脚本。
  - **#1009（模型三档、只升不降、备选配置、角色分档、旁活角色）**：
    - **1009-1（`[model_tiers]`、`min_model_tier` 只升不降、键表备选、`extends` 环检测与 `kind = "side"`）**：落盘 `[model_tiers]`（最长前缀优先、无模糊死规则、无 `default_model_tier`）、`min_model_tier` 加载期全量硬校验（含继承来源行号）、键表备选、`extends` 四步展开与环检测、`kind = "side"`、以及仓库默认表候选链基线（先沿用现行默认设备不引入 `@dev`；含断言「默认表 Gemini 写单验收仅用 Opus」；暂保留现有 `applyRoleEnvOverrides` 供测试期使用，正式运行收口归 #1138）。
    - **1009-2（两轮求值、同口径预试算锁定工人厂商、正反向不同家、独占名额满切换与端到端验证）**：`withGroupSpawnLock` 内同口径预试算锁定 `plannedVendorByRootRole`（支持 `plannedForRole` 及可选 `plannedWorkerProgram` 参数，测试直接注入、后续由 #1138 接上项目设置）、两轮非阻塞求值、非写代码队列角色（如审/验/调研）`resource:*` 名额满记暂缓并切换下一候选、单厂商（仅按可用程序判定、不按额度扣减）不降档退回同家、实际生效模型/档位写回花名册与标签、Gemini App 运行器模型档核对、拒绝 `kind = "side"` 走 `workGroups.spawn`；端到端逐条覆盖 #1009 验收：① 工人为 Claude（含并行干下 Helium 不可挑触发预试算锁 Anthropic）时验收自动起另一家；② 并行干下 Helium 可起或调用方传入 `plannedWorkerProgram = "gemini_app"` 时预试算锁 Google、验收起 Opus；③ 审查不同家检查通过；④ 第一备选号全满切第二备选；⑤ 单轮/备选乱序/降档埋错必红。
  - **#1066（默认开发设备、按设备负载调度与异步 FIFO 排队）**：
    - **1066-1a（#1099，PR #1137 在测：跨平台设备负载探测与纯函数设备准入排序）**：`MachineLoadService` 跨平台探测（macOS `kern.memorystatus_level` + `kern.memorystatus_vm_pressure_level` / Linux `MemAvailable` + `/proc/pressure/memory` 固定基线，10s TTL/3s 超时按忙）、`rankCandidateMachines` 纯函数（含负载反序埋错必红）与 `MachineSelectionRecord`。
    - **1066-1b（`[machine_groups]` 与 `@dev` 解析、`default_machine` 支持 `@dev`、`[remote_paths]`、`heavy_workload` 与 `[limits]` 设备 6 键）**：`machine` 多态与禁止混排 `m1`、`dev` 两层禁含主控机与未知设备告警、`ai_programs.*.default_machine` 接受 `@dev`、按 `(toolPolicy, mode)` 推导 `heavy_workload` 与 `[limits]` 6 个设备调度键（此时默认表 `default_machine` 暂不切 `@dev`）。
    - **1066-2（默认表 `default_machine` 切 `@dev`、按资源分队异步 FIFO 队列、持久未读事件、远端路径契约与三道防泄露收口、看板设备负载展示）**：将命令行程序 `default_machine` 切为 `"@dev"`、`SpawnWorkGroupOutput` 判别联合（含 `deduplicated`）与规范化输入摘要幂等键、带 `groupId` 的定长 sha256 `orca.spawn_key` 去重（出队同时比对 `group` 标签）与单组 16 条 / 512 KiB 排队上限、`pendingQueueEvents` 持久未读事件与 `POST /work-groups/{id}/wait` 调用方游标确认（裁剪保留最近 32 条）、按资源分队 FIFO 调度器（含 `project:*`/`slotScopes`/`repo:*` 队列、便宜准入预判 + 确定性 try-lock + 负责人换号改挂当前 `leadTerminalId` + 重启自动重建队列 + 15m 看板提醒/120m 上限）、同步临界段跨组原子占坑与按快照过滤+30s 快照年龄上限+180s 物理回收（未绑定 15m 并随步骤续期）、首次远端无仓库走 `repo_not_ready` 异步单飞 `clone` + 组锁内 `fetch`、工作目录与 `pretests` 均改为设备无关输入并按统一七步单设备顺序执行（`m1` 沿用本机路径、`[remote_paths]` 拒绝对路径与 `..`、分支加短哈希、`pretests_unchanged` 与防泄露钩子生效）、全面封堵 AI CLI 真实机器名与远端路径外泄（`ORCA_MACHINE` 改 `MachineCode`、薄命令行 `from`/`holder` 改 `terminalId`、白名单 `WorkGroupRosterAiViewSchema` 覆及 `POST /work-groups` 与 `GET /work-groups*`、抽无损清洗原语覆及工作组/名额 11 接口与 `GET /agents` 且排除问题协议结构、`PendingQuestionSchema.machineLabel` 对 AI 置 `null`/`MachineCode`）、看板展示每台设备负载/排队原因与所派角色；端到端完整覆盖 #1066 验收：① 命令行工人与验收默认落开发设备；② 标 `machine = "m1"` 落主控机；③ 开发设备断开时排队并看板写明原因不落主控机；④ 远端建工作目录、装依赖、跑测试、推分支、看板读对话；⑤ 远端推送带私人词照样被拦；⑥ 队列有等 Gemini App 项时空闲开发设备与控制面角色照常立起、按设备粒度礼让、A/B/C 三组并发（C 新快照含 A 时 B 旧快照仍计入 A）与跨组双出队只放行 1 个、超 180s 重取快照、同角色不带 `name` 但交代不同起两次得到两个独立成员、完全相同输入连发两次（含远端首次 `clone` 进行中重发）只起 1 个且第二次 `deduplicated: true`、远端 `clone` 进行中另一工作组对同一设备同一仓库起角色同样返回 `queued` 且全程仅跑 1 次克隆并在完成后两边均起成、两个组用完全相同输入起同一角色各起各的绝不串组、不在 `wait` 中时事件不丢且重启后未确认事件立返、120m 超时能拿到 `failed`、排队中服务重启自动恢复且 `orca.spawn_key` 防重起、散组取消排队；⑦ 本机覆盖含远端真实设备名（角色 `machine` 与 `[machine_groups].dev` 均写入）时，覆盖 `POST /work-groups`、`GET /work-groups*`、`GET /agents`、`/work-groups/devices/{machine}/check`、`spawn`、`wait`、`disband`、收件箱、`/slots`、`POST /questions` 的 `machineLabel` 及报错的全链路 AI CLI 输出零出现真实机器名与远端家目录，无损等值断言超 1024 字汇报摘要、错误 `code` 与 4 层以上深层字段原样不变，且反向断言 `/questions/{id}/wait` 的 `claudeHookOutput` 与交办人长回答原样不变；⑧ 把命令行程序 `default_machine` 改回 `m1` 以及把负载判断反过来，测试均必红。

## 参考与外部调研出处

- **LiteLLM Router 路由与冷却（`litellm/enterprise/` 以外 MIT，2026-12-20 核实）**：<https://docs.litellm.ai/docs/routing>、<https://docs.litellm.ai/docs/router/learn/strategies>
- **new-api 渠道优先级分组（AGPL-3.0，仅借鉴架构思路，2026-12-20 核实）**：<https://www.newapi.pro/en/docs/guide/feature-guide/admin/channel>
- **claude-swap（MIT，2026-12-20 核实）**：<https://github.com/realiti4/claude-swap>
- **agy-swap（MIT，组织私有 fork，2026-12-20 实测 0.3.2 源码与 CLI）**
- **CrewAI（MIT，2026-12-20 核实）**：<https://docs.crewai.com/en/concepts/agents>
- **Gas Town / Gas City（MIT，2026-12-20 核实）**：<https://github.com/gastownhall/gastown>
- **HashiCorp Nomad 调度器（MPL-2.0，2026-12-20 核实）**：<https://developer.hashicorp.com/nomad/docs/concepts/scheduling>
- **Kubernetes kube-scheduler (`NodeResourcesFit`) 与 kubelet Memory Pressure Eviction（Apache-2.0，2026-12-20 核实）**：<https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/>、<https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/>
- **Jenkins / Buildkite 自托管构建代理文档（2026-12-20 核实）**：<https://www.jenkins.io/doc/book/managing/nodes/>、<https://buildkite.com/docs/agent/v3>

## 盲审记录（决定第 8 条）

- **第 1–4 轮（另一家模型独立盲审，2026-12-20）**：针对初版 #1008/#1009 架构经 4 轮盲审获「通过」。
- **第 5–7 轮（另一家模型独立盲审，2026-12-20）**：针对新增的模型三档与只升不降、按比值挑号与 #1066 默认开发设备与异步排队，逐轮收口 M1–M10、F1–F6 与 N1–N3。
- **第 8–10 轮（另一家模型定向终审，2026-12-21）**：收口无损 AI 出口清洗原语（排除问题接口 `claudeHookOutput`）、无 `name` 完整输入摘要幂等键、带 `groupId` 的跨组隔离定长 `orca.spawn_key`、首次远端 `clone` 改 `repo_not_ready` 异步单飞临时目录原子改名、以及组锁补回 `#1013` 换号重起入口，进入第 11 轮定向终审。
- **第 11 轮（另一家模型定向终审，2026-12-21）**：结论「**通过**」（0 必改、0 禁用词、0 隐私泄露）；另附 3 条 1066-2 实现提醒（N1 原子改名防目标已存在嵌套目录、单飞表待改名/清理后移除、失败同样发克隆完成事件并清理超 40 分钟残留 `.cloning-*`；N2 临时终端兜底重跑换新 `tmpId` 或先清旧临时目录；N3 `repoPathHash` 对 `machineCode` 加相对路径取哈希，不依赖现查 `$HOME`）。
- **第 12–13 轮（另一家模型对齐复审，2026-12-21）**：按决定第 112、115、117–120 条收口写代码队列/固定工人 AI 程序边界、去 `worker` 默认 Gemini App 满/坏切 CLI 回退、`ORCA_ROLE_*` 仅测试用与顺延编号 ADR 0032；第 12 轮指出 6 处字面与归属必改后全部修齐，第 13 轮定向终审结论「**通过**」（0 必改、0 禁用词、0 隐私泄露），并顺手吸收 5 条细节补注形成定稿。
