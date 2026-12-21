# macOS 常驻服务调度级别定档 Interactive

本页定下 macOS 上 `orca-board` 常驻 LaunchAgent 服务的 `ProcessType` 调度档位、旧配置平滑迁移规则与诊断检查（工单 #1034），衔接 [ADR 0013](0013-segment-1-backend-status-data.md) 与 [ADR 0028](0028-install-setup-upgrade-uninstall.md)。

## 背景与问题

此前生成 macOS LaunchAgent plist 时，`<key>ProcessType</key>` 写死为 `Background`。按 Apple `launchd.plist(5)` 手册定义，`Background` 面向并非由使用者直接发起的维护作业，系统会对其施加严格的 CPU 与磁盘 I/O 限流（在 Apple Silicon 上还会倾向压到能效核）。

`orca-board` 后台服务是交办人直接在看板里交互使用的本机服务，并且会派生 `ps`、`hc` 等短命令。在机器高负载时，`Background` 档会把后台进程及其子进程一起压到最低调度档：诊断中同样的 `ps` 在不限资源时耗时 75–483 毫秒，`Background` 下拉长到 111–2,428 毫秒；连不跑子命令的 SSE 实时连接也要 1.2–5.8 秒才建好，忙时连续打开 9 次对话出现 6 次 HTTP 500（等待 3.3–15.8 秒）。

注意 plist 中的另一个键 `LimitLoadToSessionType=Background` 控制的是无桌面会话回落到 `user/<uid>` 域时的会话类型归属，与进程调度级别 `ProcessType` 是相互独立的键，必须原样保留。

## 忙时隔离实测

在 18 核 macOS 机器上，使用 `pnpm run verify:real` 启动隔离实例，于 1 分钟平均负载 87–92 的忙时条件下，对同一段 agy 对话（50 条首屏，按看板顺序先建 SSE 再请求 `GET /api/agents/{id}/conversation?limit=50`）连续执行 10 次打开，并在同 `ProcessType` 下执行 20 次 `ps -eo pid=,ppid=,comm=`（3 秒超时），测得结果如下：

| 档位（`ProcessType`） | 系统 `spawn type` | 服务重启就绪 | 10 次连续打开对话首屏 | SSE 建连 | 20 次 `ps` 耗时 |
| --- | --- | --- | --- | --- | --- |
| `Background`（对照） | `background (5)` | 30 秒 / 60 秒两次超时 | 诊断忙时 9 次 6 次 500（等 3.3–15.8 秒） | — | — |
| `Standard` | `daemon (3)` | 14,744 ms | 10/10 200，5,031.5–6,640.9 ms（中位 5,968.0 ms，0/10 < 3 秒） | 144.5–624.9 ms（中位 304.1 ms） | 20/20，722.6–2,006.8 ms（中位 1,197.3 ms，p90 1,786.7 ms） |
| `Interactive` | `interactive (4)` | 509 ms | 10/10 200，192.7–210.9 ms（中位 202.4 ms，10/10 < 3 秒） | 4.4–15.9 ms（中位 12.9 ms） | 20/20，45.6–718.8 ms（中位 48.3 ms，p90 58.3 ms） |

验收门槛要求负载 80 以上时连续打开 10 次对话全部 200 且每次在 3 秒内。`Standard`（`daemon (3)`）全部超过 5 秒、0/10 达标；`Interactive`（`interactive (4)`）全部在 211 毫秒以内、10/10 达标，且服务重启从 14.7 秒降到 509 毫秒。

## 定了什么

1. **单一来源定档 `Interactive`**：在 `apps/cli/src/system-service/service-spec.ts` 导出常量 `DARWIN_SERVICE_PROCESS_TYPE = "Interactive"`，供 plist 渲染、旧配置迁移与 `orca doctor` 共用。新生成的 LaunchAgent plist 写入 `<key>ProcessType</key><string>Interactive</string>`，不再写入 `ProcessType=Background`；无桌面回落 `user/<uid>` 时照旧保留 `LimitLoadToSessionType=Background`。
2. **旧 plist 升级自动改写、首次托管升级边界与回滚原样保真**：
   - 在 `restartDarwinService`（`orca service restart` 与 `orca upgrade` 共用的重启入口）里，默认先检查已安装的 plist；若 `ProcessType` 缺失或不为 `Interactive`，先在停服前原子改写该键为 `Interactive`（原样保留 `Label`、`ProgramArguments`、`EnvironmentVariables`、`LimitLoadToSessionType` 等其余全部字段；避免停服后写盘失败导致服务一直停着），再执行 `launchctl bootout` 与 `launchctl bootstrap` 加载生效；若已是 `Interactive` 则不改写文件。
   - **首次托管升级边界**：从本单之前的旧托管版本首次运行 `orca upgrade` 时，发起升级的是旧版进程代码，其重启步骤执行的是旧版 `restartDarwinService`，因此该次升级本身不会改写旧 plist；升级完成后运行 `orca doctor` 会立即报 `warn` 并提示运行一次新版 `orca service restart` 完成自动迁移与重启。对于先更新代码再运行新版 `orca service restart` 的升级流程，以及从本版起之后的 `orca upgrade`，重启时会自动改写旧 plist 为 `Interactive` 并生效。
   - **回滚原样保真**：回滚路径（`orca upgrade --rollback`、升级失败自动恢复以及 `orca setup --adopt` 核对失败自动恢复）显式传入跳过改写选项，重启时不再改动磁盘上的 plist。其中来自 `orca setup --adopt` 的安装（核对失败自动恢复、接管后 `orca upgrade --rollback`）会把接管前备份下来的旧 plist 原样写回并重新加载，备份文件亦不被改写；普通版本间的 `orca upgrade --rollback` 与升级失败自动恢复不备份也不还原 plist，沿用当时磁盘上的内容（若升级的重启步骤已把它改写为 `Interactive`，则保持 `Interactive`）。
3. **`orca doctor` 只读体检**：在 macOS 上检查已安装服务的 plist `ProcessType` 与（服务运行时的）`launchctl print` 中 `spawn type`（查询超时对齐 `10_000` 毫秒）：
   - plist 为 `Interactive` 且运行中 `spawn type` 为 `interactive`（或服务未运行）时标 `pass`；
   - plist 仍为 `Background`、缺失或其他非 `Interactive` 值时标 `warn`，提示运行 `orca service restart` 自动更新并重启；
   - plist 已是 `Interactive` 但运行中 `spawn type` 仍非 `interactive`（例如改了文件尚未重启）时标 `warn`，提示运行 `orca service restart` 重启生效；
   - 查询 `launchctl print` 发生超时或非未加载报错时标 `warn`（不静默判 `pass`），提示核对 `launchctl` 或运行 `orca service status`；
   - 全程只读、不写文件、不输出本机绝对路径；Linux 上不执行 `launchctl` 也不误报。

## 考虑过的做法

- **`Background`（维持现状）**：`launchd` 对其施加最严格的 CPU 与 I/O 限流（`spawn type = background (5)`），机器高负载时服务重启多次超时、打开对话大量 500，且与 `launchd.plist(5)` 对交互服务的定位相悖。不选。
- **`Standard`（或省略 `ProcessType` 键）**：`launchd.plist(5)` 说明省略该键等价于 `Standard`（`spawn type = daemon (3)`），系统仍施加轻度资源限流。忙时实测 10 次打开对话耗时 5,031.5–6,640.9 毫秒（0/10 小于 3 秒），未达到验收标准。不选。
- **`Adaptive`**：按 `launchd.plist(5)` 定义，`Adaptive` 依赖原生 XPC 连接（`xpc_transaction_begin(3)`）在 `Background` 与 `Interactive` 间动态切换；`orca-board` 后台是 Node HTTP/SSE 服务而非 XPC 服务，无法触发升档。不适用。
- **`Interactive`（选这个）**：与前台应用同级调度（`spawn type = interactive (4)`），不施加限流。忙时负载 87–92 下 10 次打开对话全部 200 且仅需 192.7–210.9 毫秒（中位 202.4 毫秒），`ps` 中位 48.3 毫秒，重启 509 毫秒，满足验收标准；仅在无新请求时进程本身休眠，不额外空转占核。

## 参考资料

- Apple macOS 系统手册 `launchd.plist(5)`（`ProcessType` 节：`Background` / `Standard` / `Adaptive` / `Interactive` 语义与限流说明，参见 <https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html> 与本机 `man 5 launchd.plist`）。
- 开源常驻服务对比：纯后台同步服务如 Syncthing（<https://github.com/syncthing/syncthing/blob/main/etc/macos-launchd/syncthing.plist>）显式采用 `Background` 与 `LowPriorityIO`，而本机交互代理与高频响应服务在 Apple Silicon 上需设为 `Interactive` 以避免被压到能效核导致延迟飙升。
