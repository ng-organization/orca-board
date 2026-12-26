# 起工作组：表驱动与跨设备派活（团队进看板第一块）

工作组（决定第 69、94、96 条）通过同一套契约接口与 `orca` 命令（决定第 15、25 条，ADR 0006、0010、0024）在任意连通的 `herdr-core` 设备上起组、派角色、排队、等待与往上报：对接和第一层会起下级的角色固定在主控机，代码只经 Git 远端流转，工作组归属与上报标签贴在终端身上、原子名额与收件箱落在主控机 `herdr-core` 文档上，AI 程序、角色、账号短名与项目规则全部三层表驱动（决定第 40 条），派活前硬核对目标设备版本、防泄露替身与原话纯哈希快照，Gemini App 作为可选能力仅在通过检查的 macOS 设备上启用。

补充：ADR 0024 做法第 4 条（团队进产品）；替代 `orca run claude` / `orca run agy` 与 `packages/charters` 硬编码两家 AI 程序的做法（决定第 94 条③）；清理 `packages/contract` 中第 69 条之前遗留的旧角色枚举。
取代：ADR 0014「工作组整组归干活的项目」一段中「同一台电脑上…不同电脑上的同名 `group` 分开算」对 `orca` 工作组的限定（见下文第 1 节与 `GLOSSARY.md`「项目」词条修订，外部非 `orca` 生成的 `group` 标签仍按设备分开算）。

## 为什么要定这个

- 多组并行开发时，命令行 AI 程序与测试全压在单台设备上会把 CPU 与内存打满，而连通的高配设备闲置；需要按表把命令行 AI 程序派到任意连通设备，同时把依赖桌面界面的 Gemini App 留在通过检查的 macOS 设备上。
- 现行本机开发试验脚本把工作目录、收件文件、Gemini 排队位、账号编号全部绑死在单台本机，无法跨设备，也不是装看板的人都能用的正式组件（照 ADR 0002 从零设计产品组件，借鉴踩过的坑而不照搬，做好后退役试验脚本）。
- 开工前在两台连通设备（均为 `herdr-core 0.1.23`）及隔离会话中完成了跨机能力与断线实测（见工单 #746 评论），据此定下不可逆的架构边界并经另一家模型盲审（决定第 8 条）。

## 定了什么

### 1. 拓扑、跨设备执行与断线恢复

- **星形拓扑与主控机角色固定**：
  - `herdr-core` 的多机连接是星形：只有主控机（看板后台所连的本机核心，执行过 `hc machine add`）看得见全部设备；`hello.core` 仅允许拨入方（主控机）的终端作为远端终端的父终端。
  - 因此**底座、`liaison`（对接），以及第一层中声明 `can_spawn_children = true` 的协调角色（仓库默认角色表中为 `dispatcher`（调度）），一律固定在主控机（`m1`）运行**；第二层工作组负责人（如 `lead`）跟着自己那一组落在同一台设备上运行，组内成员不得跨机拆分。代码只认底座、`liaison`（对接）及 `layer === 1 && can_spawn_children = true` 属性，不按角色名硬编码其他角色。三层配置校验时硬拒绝把锁定角色覆写到远端设备（也不继承其 AI 程序的远端 `default_machine`），报错说明原因。
- **一套接口、主控机单写源（决定第 15、25、69 条）**：
  - 工作组全部操作（`start`、`spawn`、`report`、`wait`、`list`、`disband`、名额 `acquire`/`release`、`device check`）定义在 `packages/contract`，由主控机后台提供服务并驱动 `orca` 命令，看板与 AI 共用；不建状态机中枢，后台重启后直接从 `herdr-core` 终端标签与文档重建状态。
- **状态分层落在 `herdr-core`（对齐现有标签键）**：
  - **终端标签（`terminal.label`）**：沿用现有代码已读取的键名，避免与 `agent-recognition.ts`、`question-caller-meta.ts` 脱节：
    - `group=<全局唯一组号>`、`orca.role=<角色名>`、`orca.provider=<AI程序ID>`、`orca.name=<显示名>`；
    - 新增 `orca.ticket=<工单号>`、`orca.model=<模型编号>`、`orca.account=<账号短名>`，以及上报兜底标签 `orca.report=<done|decide|stuck>`、`orca.report.seq=<递增正整数>`、`orca.report.ref=<PR或工单评论链接>`。
    - 同时把 `question-caller-meta.ts` 中硬编码的 `orca.role === "worker"` 改为按角色表属性（如 `escalate_questions_to_parent`）判定，落实决定第 94 条②。
  - **主控机 `herdr-core` 共享文档（`doc.get` / `doc.set`，带 `version` CAS 与 `doc` 事件）**：
    - `owg-<groupId>`：工作组花名册（项目 ID、工单号、负责人地址、成员列表、各成员已送达的 `deliveredReportSeq`、各设备登记的 worktree 路径与分支）。`groupId` 采用紧凑全局唯一格式 `wg-<单号>-<6位随机>`（如 `wg-746-a3f9c1`），保证所有文档名均远低于 `herdr-core` 32 字符上限（`1-32 of a-z 0-9 - _`）。
    - `oin-<groupId>`：汇报收件箱，只保留未读条目与最近 50 条的紧凑摘要及外部链接（`{ id, seq, time, from, role, kind, summary, links }`），长正文与测试证据放 GitHub PR / 工单评论，避免触及 `doc.set` 1 MiB 上限。
    - `orca-slots`：单一原子并发名额与排队文档（避免把 32 位机器 `id` 拼进文档名导致超出 32 字符上限），内部按作用域键涵盖两层独立约束——① 决定第 94 条④「同一项目最多同时几个」；② 独占资源上限（如 Gemini App 按「设备 ID + App（+ 账号）」上限为 1）。不预先做优先级档位（第 94 条④未要求，按「出过事再加」）。
- **名额回收与设备离线保护**：
  - 自动回收名额的唯一条件：**持有者所在设备为主控机本机（`m1`，`machine.list` 只列添加进来的远端设备、不含本机，故主控机本机终端视同 `connected`）或在 `machine.list` 中状态为 `connected`，且该持有者终端已 `finished` 或 `removed`**。
  - 当持有者所在设备处于 `unreachable` / `connecting` / `needs_login` 时（`terminal.list` 不返回离线设备终端），**严禁自动释放名额**；保留占用并在看板醒目标注「设备离线占用」，仅允许负责人或交办人确认后手动释放，防止重连后把第二件活塞进单名额资源（如 Gemini App）。
- **跨设备父子终端与断线实测结论**：
  - 后台跨设备起子终端时，调用 `terminal.run` 传 `on: "<设备名>"` 与 `caller: "<主控机父终端地址>"`，**绝不传 `parent`**（实测 `on` + 显式 `parent` 只在远端查找报 `not_found`/`machine_unknown`，而 `on` + `caller` 原生建立跨机父子链，且 `wait --children any` 对远端退出和 OSC 7501 状态变化均即时唤醒）。
  - **断线保活实测结论（隔离 `HC_SESSION` 实测，见 #746 补测评论）**：强杀主控机与远端间的 SSH 连接并保持链路断开 12 秒（`state: "unreachable"`），未传 `outlive_parent` 的远端子终端**保持 `live` 不被误杀**；断线期间远端向自身终端贴标签成功；重连后主控机立即同步到离线期间所写标签且父子关系完整，之后显式杀掉主控机父终端仍正常触发远端子终端 `finished (killed)`。注：本次补测仅覆盖 12 秒断链；M1c 真机验证阶段须补测主控机休眠/断链 10 分钟以上的情形，若更长时间断链会导致远端子终端被收掉，则改为远端角色统一传 `outlive_parent: true` 并由主控机后台在工作组解散时统一清理（有「每小步推送分支」兜底，切换成本极低）。
- **往上报两步防丢 + 离线对账**：
  - 远端角色调用 `orca` 往上报时分两步：① **先调本机 `herdr-core` 给自身终端贴标签**（`orca.report`、`orca.report.seq`、`orca.report.ref`），只走本机 socket，主机休眠、后台重启或 Tailscale 断线时照样写得进；② **再经主控机 Tailscale HTTPS 接口**把结构化汇报写入主控机 `oin-<groupId>` 并触发 `terminal.send` 叫醒上级。
  - 主控机后台订阅 `events.subscribe`（含断线重连与后台重启后的全量快照），比对远端终端的 `orca.report.seq` 与 `owg-<groupId>` 里记录的 `deliveredReportSeq`，发现未送达序号即幂等补写入收件箱并叫醒上级。终端标签存最新一次上报，断线期间若连报多次，对账补回最新一条（实操中角色报 `done`/`decide`/`stuck` 后即停下等回复，不连报）。
- **远端如何调用 `orca`**：
  - 主控机后台为每个角色实例签发绑定 `workGroupId` 与 `roleInstanceId` 的 bearer 凭证（决定第 25 条），经 `herdr-core` `file.write`（模式 `0600`）写入目标设备的角色私有临时目录，同时投放一份与当前 `CONTRACT_VERSION` 对齐的单文件轻量 `orca` 命令行客户端并注入该终端 `PATH`、`ORCA_API_URL`、`ORCA_TOKEN_FILE`；角色终端退出时自动吊销凭证并清理临时目录。这样远端设备无需预先全局安装 `orca`，契约版本始终一致。
- **代码只经 Git 远端流转与掉线接续**：
  - 每台设备维护本地仓库克隆：起角色前经 `machine.exec` 检查目标设备是否已有对应 `origin` 的克隆；没有则执行 `git clone`（大仓库可能超 `machine.exec` 600 秒上限，自动改用临时 `terminal.run --on` 执行并等其退出），已有则 `git fetch`，再在设备数据目录下建独立 `git worktree` 和分支；工人提交后直接推 GitHub；解散时只清理本组登记且干净的 worktree（有未提交改动默认保留除非强制）。
  - 角色章程要求工人每完成一个小步即推送到远程分支；若某远端设备长期 `unreachable`（关机或断网），负责人可在另一台连通设备上从该远程分支拉起新工人接续干活，并手动释放原设备占用的名额。
- **修正现有看板跨设备识别与组归项目规则**：
  - `apps/server/src/service/board-machine-registry.ts`：实测 `herdr-core 0.1.23` 主控机视角下，远端终端的 `parent` 若不含 `/` 表示父终端在主控机 `m1`（远端同机父终端自带 `<设备名>/` 前缀），修正 `resolveParentTerminalId` 不再把裸 `parent` 误归为远端本机。
  - `apps/server/src/service/board-project-grouping.ts`：**取代 ADR 0014 中「不同电脑上的同名 `group` 分开算」对 `orca` 工作组的限定**：由 `orca` 生成带固定前缀与随机后缀的全局唯一组号（`wg-<单号>-<6位随机>`，正则 `^wg-[0-9]+-[a-z0-9]{6}$`）；仅对符合该格式的 `group` 标签跨设备联合归入同一 `remote_repo` 项目，其余手工/外部 `group` 标签（如 `group=side`）仍按 `${machineCode}:${groupLabel}` 按设备分开算，防止无关终端撞名并错项目。

### 2. 三层表驱动配置（决定第 40、69、94 条）

沿用三层配置（仓库默认表 → `~/.config/orca-board/` 本机覆盖 → 环境变量单值覆写，Zod 校验并报行号与修法；仓库默认表不写任何设备名、账号信息或私人路径，零配置即可在本机跑通）：

1. **项目默认推断（决定第 94 条①）**：
   - 看板认出的项目直接可用：工单来源由 `origin` URL 推断（默认 GitHub）；工作副本根按各设备数据目录约定推导；**合入方式先从仓库设置推断**（如 GitHub 经 `gh api repos/<owner>/<repo>` 读取 `allow_rebase_merge`、`allow_squash_merge`、`allow_merge_commit`：仅允许一种时直接选用，允许多种时按 `rebase` 保留作者与线性历史 → `squash` → `merge` 顺序选取，并带 `--match-head-commit`）；本机项目配置可覆盖上述任意项（覆盖了仓库禁止的合入方式时报错）。
2. **角色表（决定第 94 条②）**：
   - 仓库默认表定义两层角色（第一层：`liaison`、`dispatcher`、`verifier`；第二层：`lead`、`worker`、`reviewer`），本机配置可自由增删角色。
   - **代码只硬编码识别 `liaison`（对接）**；移除 `packages/contract` 中第 69 条前遗留的旧角色枚举，改校验角色标识符格式并由角色表解析属性（层、章程、调用方式、AI 程序、固定模型编号、账号短名、目标设备覆写、`can_spawn_children`、`must_differ_vendor_from`、`escalate_questions_to_parent`、并发上限）。
3. **AI 程序表（决定第 94 条③⑤⑥）**：
   - 每条 AI 程序声明：`id`、`mode`（`cli` | `gemini_app`）、`default_machine`（`m1` 或 `herdr-core` 机器 `id`，不随 `hc machine rename` 失效）、`adapter`（`builtin:claude_code`、`builtin:agy`、`builtin:codex`、`builtin:gemini_app` 或 `custom`）、启动命令模板、`model_check` 核对命令、`model_vendor` 映射规则。`custom` 按启动命令拉起并在看板显示状态「未知」。
   - **模型硬核对（决定第 94 条⑤）**：表里写固定模型编号；起角色前在**目标设备**上核对可用模型列表（带短时缓存），查不到或编号不在列表中即停下报错，不自动猜或静默降级。
   - **「不同家」按模型厂商判定（决定第 94 条⑥）**：只比较模型所属厂商（如 `anthropic`、`google`、`openai`），与使用哪个 AI 程序无关。只装一家模型厂商时照第 50 条③退到同家不同模型并在工作组元数据与看板醒目标出；装了两家而不同家暂不可用时等待或报错，不静默降为同家。
4. **账号短名与设备 `id` 绑定（#746 目标）**：
   - 角色表只写语义短名（如 `claude-ultra`、`agy-helium`），不写设备局部数字编号（不同设备上同一批账号的本地编号可能不同）。
   - `~/.config/orca-board/` 本机配置按 `herdr-core` 机器 `id`（或 `m1`，不随 `hc machine rename` 失效）映射账号短名到该设备的账号工具薄适配参数（照第 54 条思路不并入 `cswap`/`agy-swap` 本身；第 54 条已被第 69 条改写，此处仅沿用其薄适配思路）；无换号工具的设备直接使用默认账号。

### 3. 派活前目标设备安全与环境核对（#746 目标）

向任意设备派角色前，主控机经 `herdr-core` `machine.exec` 执行预检（`orca device check <代号>`，结果可缓存并在起角色前核验）；**安全硬检查任一项不过即拒派，不提供绕过开关**：

1. **`herdr-core` 版本下限**：主控机与目标设备 `hc` 版本均须 `>= 0.1.23`（跨机 `caller` 父子、反向 4 方法、远端 `doc` 事件、断线保活均基于 `0.1.23` 实测；过旧即拒派并给出 `hc machine update <设备>` 命令）。
2. **推送前防泄露替身与扫描器核对**：
   - 目标设备 `PATH` 中的 `git`、`gh` 确为防泄露替身且快照完整；
   - 替身快照 `manifest.json` 的 `version` 与快照摘要（`ORCA_BOARD_SHIM_DIGEST`）与主控机当前版本一致；
   - `gitleaks` 版本与仓库钉定版本一致，且目标设备本机私人词配置存在可读。
3. **交办人原话纯哈希快照同步（只传切片哈希、按敏感数据保护）**：
   - 现有 `packages/leak-scan` 原话缓存虽只存 shingle 哈希与布隆过滤器，但 `files` 表含本机 `dev`/`ino`/`path_hash`。新增只读导出的**纯哈希快照**格式，仅保留 `schema_version`、`hash_key`、`bloom`、`bloom_sha256`、`postings`、`docs.at_ms` 与整包 `snapshot_sha256`，彻底剥离 `files` 表与一切路径/inode/原文。
   - 派活前核对目标设备远端快照的 `snapshot_sha256`；缺失或不一致时经 `herdr-core` `file.write`（超 8 MiB 时分片写入再原子替换）同步并复验摘要，同步失败即拒派。
   - **派活后持续同步与敏感级别**：主控机在交办人有新对话时（防抖合并约 1 分钟）把新版纯哈希快照推送给当前有活跃工作组成员的远端设备，并周期发送主控机同步心跳；远端替身推送前按「最后一次收到主控机心跳的时间」判定快照是否过旧，主控机休眠或断线期间远端暂停推送、待主控机醒来同步最新快照后再推（不放松防泄露，第 70 条）。鉴于快照含 `hash_key` 且 `postings` 带位置列 `pos`（6 词短切片 + 64 位带密钥快速哈希），持有文件者存在逐词穷举还原风险，**纯哈希快照按与交办人原话同等敏感级别保护**：只发往交办人自己连通的设备、权限 `0600` 放私有目录、设备移除时一并删除。
4. **运行环境与仓库可达检查**：检查 `gh auth status`、项目所需运行时（如 Node / pnpm）及 Linux `keeps_running_after_logout`（systemd linger）；缺项报明原因与修法。

### 4. Gemini App 可选能力（#746 目标 & 决定第 94 条④）

- `mode = "gemini_app"` 的角色只能调度到通过全部 4 项检查的 macOS 设备：① 操作系统为 macOS；② Gemini App 已安装且已登录；③ macOS 辅助功能权限已授予 **`Herdr Core.app`**（非 `Herdr.app`，并在新开终端中核验）；④ 当前未锁屏。
- 缺失操控依赖（`gemini-task-worker` 技能、`agent-desktop`）时，仅向交办人询问一次，同意后自动安装到家目录；Gemini App 本体、账号登录与系统辅助功能权限仅给分步引导，绝不自动绕过系统授权。
- 运行方式：在目标 macOS 设备的 `herdr-core` 终端内运行内置 `gemini_app` 适配进程，由其驱动 `agent-desktop` / 文件桥并向外发 **OSC 7501** 状态（纳入 `wait --children` 与看板实时状态）；中途锁屏或掉登录时立刻报 `blocked` 并往上报「卡住了」，不盲目重试。
- 名额按「设备 ID + App（+ 账号）」记在主控机 `orca-slots` 文档（默认上限 1），与「同一项目最多同时几个」两层并存；没有通过检查的 macOS 设备时直接报「卡住了」，不悄悄降级为命令行版。

## 考虑过的做法

### A. 跨设备状态记账与往上报路径
- **选项 1（选这个）：主控机单写 `herdr-core` 文档（`owg-*`、`oin-*`、`orca-slots`）+ 远端往上报「先贴自身终端标签，再调主控机 HTTPS，后台按序号对账」**。
  - 好处：契合 `herdr-core` 星形拓扑；单核心 CAS 保证并发名额与收件箱原子性；先贴本机终端标签确保断线/休眠不丢报告，HTTPS 通道保持一套契约（决定第 15、25 条）和结构化校验；重连自动补送。
- **选项 2（不选）：纯 HTTPS 上报、不贴终端标签**。
  - 不选原因：主控机休眠、后台重启或 Tailscale 断线时远端汇报无本地落点会直接丢失。
- **选项 3（不选）：各设备各自写本机 `herdr-core` 文档再由后台合并**。
  - 不选原因：并发名额无法跨多个核心做单次原子 CAS，还会引入双写合并与状态机复杂度（违背决定第 69 条）。注：#1854 起允许第二层 `lead`（负责人）落在工作组所属开发机运行，但状态仍由主控机单写源统一记账；起下级由主控机后台代发并限制同机，目标开发机断开时直接 4xx 拒绝，不回落 `m1`。
- **选项 4（不选）：工作组与汇报状态落主控机 SQLite**。
  - 不选原因：违背工单 #746「全部记在 herdr-core 上，所有设备和看板都看得到」以及 ADR 0024「命令不存状态」。

### B. 断线与离线设备的名额处理
- **选项 1（选这个）：仅在持有者设备 `connected` 且终端 `finished`/`removed` 时自动回收名额；设备离线时保留名额并在看板标出、允许手动放**。
  - 好处：防止网络抖动导致单名额资源（如 Gemini App）被并发塞入两件活。
- **选项 2（不选）：只要持有者终端不在 `terminal.list` 活列表中就自动释放名额**。
  - 不选原因：`terminal.list` 在设备 `unreachable` 时本就不含该设备终端，断网瞬间即误放名额。

### C. 代码在设备间的流转方式
- **选项 1（选这个）：代码只经 Git 远端流转，每台设备维护本地克隆并按单建独立 worktree，工人每小步推送分支**。
  - 好处：隔离并发改动、无跨架构构建产物污染、设备掉线后可直接在另一台设备从远程分支重起接续。
- **选项 2（不选）：`rsync` / `hc file` 同步工作目录或挂载网络文件系统**。
  - 不选原因：跨架构 `node_modules` 与本机二进制冲突、文件锁脆弱，且绕开 Git 提交边界。

### D. 交办人原话比对数据跨设备方案
- **选项 1（选这个）：主控机导出剥离路径/inode 的只读纯哈希快照，派活前核验同步 + 活跃期间增量推送，按原话同等敏感级别（`0600` 私有目录、撤设备即删）保护，远端双库比对**。
  - 好处：原话正文不出主控机、不覆盖远端本机缓存、覆盖派活后的新对话。
- **选项 2（不选）：同步主控机对话原文到远端重建索引**。
  - 不选原因：直接违背工单 #746「只传切片的哈希，不传原话」与防泄露原则。
- **选项 3（不选）：远端每次推送把 diff 发回主控机在线比对**。
  - 不选原因：强耦合主控机在线状态，重写替身网络路径增加故障面。

### E. AI 程序扩展与账号配置
- **选项 1（选这个）：AI 程序表驱动（内置适配 + 自定义命令状态记「未知」），「不同家」按模型厂商判；表里写账号短名，本机按机器 `id` 映射到底层账号工具薄适配**。
  - 好处：完整落实决定第 94 条③⑤⑥，换设备或改设备名都不破坏配置。
- **选项 2（不选）：继续在代码中硬编码 `claude_code | agy` 与设备局部数字账号编号**。
  - 不选原因：每加一家 AI 程序都要改多处代码，不同设备账号编号不一致极易错配。

## 盲审记录（决定第 8 条）

- 第 1 轮盲审（另一家模型先独立设计再对照草稿）：结论「改了再过」，提出 5 条必须改（离线设备名额误放、断线恢复与离线标签兜底及补测断线保活、起下级角色固定主控机、跨设备 `group` 合并取代 ADR 0014 与全局唯一组号、合入方式由仓库设置推断）及 5 条建议（原话哈希持续同步与敏感定级、Gemini App 细化与 `Herdr Core.app` 权限、标签键与现有代码对齐及去硬编码 `worker`、`hc >= 0.1.23` 下限、收件箱 1 MiB 窗口裁剪）。
- 上述 5 条必须改与 5 条建议已全部采纳并改入本篇；断线保活（隔离 `HC_SESSION` 杀 SSH 链路 12 秒）与离线自贴标签重连同步已补测通过。
- 第 2 轮复审：结论「通过」，顺带提示 3 点实施补注（标注断线仅测 12 秒并在 M1c 补测长睡、所有 `herdr-core` 文档名控制在 32 字符以内、原话快照过旧改按主控机最后心跳判定且主控机休眠时远端暂停推送待同步后再推），均已补入本篇。

## 后果与实施单要解决的事

- **仓内自动检查约束**：
  - `packages/contract` 禁止引入 `node:*`（ADR 0012）。
  - `apps/cli`、`packages/contract`、`packages/host-runtime`、`packages/charters` 已开启 `check:layout`（`tools/layout/opened-blocks.ts`）；`tools/layout/vocabulary.ts` 尚无 `work-groups` / `team` 词条，新增顶层功能目录需带 `check-adjustment` 增补词表，或先落入既有功能域（`agents`、`config`）。
  - 修改 `packages/leak-scan` 或替身只收紧与补跨机快照支持，绝不放松任何防泄露检查（决定第 70 条）。
  - 新增界面与 CLI 文案先读 `docs/ui-copy.md` 并同步写入 `packages/i18n` 双语词典，不触发 `GLOSSARY.md` 禁用词检查。
- **增量拆单顺序**：
  1. **ADR 0026 与 `GLOSSARY.md`（本篇定稿 PR）**：补「AI 程序」词条、补清「审查」不同家说明、按本篇取代规则更新「项目」词条。
  2. **最小可用闭环（M1）**：
     - **M1a**：修复看板跨机 `parent`（裸 `parent` 归 `m1`）与跨机 `orca` 唯一组号归项目；补 `herdr-client` / `herdr-dispatch` 对 `doc.get/doc.set`、`terminal.run(caller)`、`terminal.wait`、`file.read/write` 与 `doc` 事件订阅。
     - **M1b**：三层表驱动配置（角色表、AI 程序表、流程表、项目默认推断含仓库合入方式探测，硬校验会起下级角色固定在 `m1`）；清 `packages/contract` 旧角色枚举；`packages/charters` 与 `question-caller-meta.ts` 改为表驱动；实现工作组契约接口、`owg-*` / `oin-*`（窗口裁剪、≤32 字符）/ `orca-slots`（单一文档、离线保留名额）与终端上报标签序号对账。
     - **M1c**：跨设备起角色与最小闭环贯通（自动 `clone` / `fetch` / `worktree`、轻量 `orca` CLI 与绑定凭证投放、AI 程序表驱动启动 + 模型硬核对 + 不同家厂商判定、`orca work-group` 命令与真机端到端验证：主控机起负责人、远端起工人、推分支、先贴标签再经 HTTPS 上报，主控机与看板均可见）。
  3. **推送前防泄露与版本核对（M2）**：`hc >= 0.1.23`、`git`/`gh` 替身版本与完整性摘要、`gitleaks` 版本、私人词配置核对，不符拒派。
  4. **交办人原话纯哈希同步（M3）**：只读纯哈希快照导出、跨机分片传输与 `snapshot_sha256` 核验、活跃设备增量推送、`0600` 私有存储与撤设备清理、远端双库比对。
  5. **账号短名映射（M4）**：角色表账号短名与按机器 `id` 映射的账号池薄适配。
  6. **Gemini App 可选能力（M5）**：macOS 四项预检（含 `Herdr Core.app` 辅助功能权限）、缺失技能/`agent-desktop` 询问一次安装、App/登录/权限引导、OSC 7501 适配进程与「设备 ID + App」单名额排队。

## 参考

- 工单 #746 及跨机实测与调研评论（2026-12-18）：<https://github.com/ng-technology-llc/orca-board/issues/746>
- [herdrdev/herdr-core](https://github.com/herdrdev/herdr-core)（Apache-2.0）：`hc 0.1.23` OpenRPC 契约与跨机实测
- [Claude Code Agent Teams](https://code.claude.com/docs/en/agent-teams)：worktree 隔离与结构化信箱
- [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban)（Apache-2.0）：任务卡与独立 Git worktree 隔离
- [jayminwest/overstory](https://github.com/jayminwest/overstory)（MIT）：表驱动多 AI 运行时适配层
- [awslabs/cli-agent-orchestrator](https://github.com/awslabs/cli-agent-orchestrator)（Apache-2.0）：分级委派与收件箱模型
- [gastownhall/gastown](https://github.com/gastownhall/gastown)（MIT）：状态外置持久化
