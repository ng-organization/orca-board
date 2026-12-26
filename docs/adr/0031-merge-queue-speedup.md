# 合并队列提速：去掉空转任务、同 PR 去重、同时构建数随检查机升到 60 台放宽

> 现行状态（照决定第 157 条）：GitHub 组织升到 Team 套餐，同时能用的检查机从 20 台变成 60 台。合并队列一次跑几组以仓库 Ruleset `main-merge-queue`（ID `29958705`）的实际设置为准，不在文档里抄死数；查看位置为 GitHub 仓库 Settings → Rules → Rulesets → `main-merge-queue`，或运行下文「正式上线与一键回退」里的 `gh api` 读取命令（`grouping_strategy=ALLGREEN`）。下文里「5 降为 2」是当时 20 台检查机时的做法，保留作历史；其余因检查机不够才立的限制哪些留着、哪些拆了，见「现行检查机限制核对（60 台）」。

本页定下「把合并队列里一次检查的中位时长从 33.2 分钟压到 16 分钟以内，同时检查和测试一条不少」的方案（工单 #1107，属母单 #1096 子单 3；照决定第 103 条「CI 时长算进验收，交办人用的功能和安全检查一样不少」）。衔接合并队列接入时定下的触发与主干信任根做法（#751，`merge-group-guard.yml`）与 ADR 0012（PR 防改松守卫）。

## 背景与问题

最近 50 次已完成的 `merge_group` 触发 `ci.yml` 运行（全为 `success` / `failure`，`cancelled` 为 0）：

| 指标 | 数值 |
| :- | -: |
| 成功 / 失败 | 30 次 / 20 次，失败率 40.0% |
| 墙钟中位 | 33.2 分钟 |
| 墙钟平均 | 34.2 分钟 |
| P90 | 46.8 分钟（范围 15.1–57.8 分钟） |

另两个必过工作流（最近 20 次 `merge_group`）：`secrets.yml`（`gitleaks`）等机器中位 1.90 分钟 + 真在跑中位 5.33 分钟；`merge-group-guard.yml`（`guard`）等机器中位 2.52 分钟 + 真在跑中位 0.35 分钟，均 0 失败。

### 各任务「等机器」与「真在跑」（最近 30 次已完成运行，单位分钟，取中位）

| 任务 | 失败数 | 等机器 | 真在跑 | 合计 | 说明 |
| :- | -: | -: | -: | -: | :- |
| `pr-guard` | 0 | 4.08 | 0.07 | 4.13 | 全空转，却阻塞后续 9 个测试任务创建 |
| `bug-regression` | 0 | 6.45 | 0.07 | 6.51 | 全空转，仍占机排队 |
| `static` | 0 | 3.98 | 2.90 | 6.84 | 15 项静态检查 |
| `test-unit` | 0 | 5.38 | 3.37 | 8.62 | 717 文件 / 5,283 条 |
| `test-integration` | 10 | 6.02 | 2.44 | 8.69 | 188 文件 / 1,098 条 |
| `test-e2e` 分片 1–6 | 0 | 10.98–12.38 | 3.83–5.53 | 15.48–17.32 | 6 分片共 298 文件 / 1,583 条 |
| `check` | 10 | 1.28 | 0.07 | 1.36 | 汇总门禁 |

结论：纯执行关键路径只有约 5.5 分钟，80% 以上的耗时是排队等 GitHub 免费公开仓库的 20 台并发机器（单次 `merge_group` 共起 14 个任务：`ci.yml` 12 个（`pr-guard`、`bug-regression`、`static`、`test-unit`、`test-integration`、6 个 `test-e2e` 分片、`check`）+ `gitleaks` 1 个 + `guard` 1 个，总机时 43.6 分钟）。根因有四条，均已实测：

1. **僵尸 `merge_group` 运行**：Ruleset `main-merge-queue`（ID `29958705`）当前 `max_entries_to_build` 为 5。前排条目失败被踢后，后排 4 个堆叠条目会被销毁重建，但 `merge_group` 事件只有 `checks_requested`，GitHub 不会自动取消已作废临时分支上的旧运行。实时核查正在排队或运行的 12 个 `merge_group` `ci.yml` 运行：**7 个（58%）的 `head_sha` 已不在活跃队列里**，3 个 `in_progress` 的运行全部是僵尸，把真正排在队头的 PR 挡在外面。
2. **`pr-guard` 与 `bug-regression` 在 `merge_group` / `push` 上空转并形成串行阻塞**：见下节。
3. **`pull_request` 没有 `concurrency`**：最近 100 次 `ci.yml` 运行里同一 PR 分支出现 15 次重叠未取消的旧运行，与合并队列抢同一个 20 台机器池。
4. **偶发失败集中且没进自动台账**：最近 15 次 `merge_group` 失败里 14 次（93%）集中在两条已知的 `integration` 偶发失败（#1078、#1077）。

## 零检查实证：被跳过的两个任务本来就什么都不检查

改动前（提交 `d5e27d0e` 的 `.github/workflows/ci.yml`）：

- `pr-guard`：5 个步骤（`checkout`、`pnpm/action-setup`、`setup-node`、安装依赖、`Evaluate PR linked issues and protected files`）**全部**带 `if: github.event_name == 'pull_request'`。
- `bug-regression`：12 个步骤**全部**带 `if: github.event_name == 'pull_request' && needs.pr-guard.outputs.is_bug == 'true'`（其中一步再加 `mode == 'normal'`）。
- 运行证据：最近 30 次 `merge_group` 里这两个任务每次都只跑 `Set up job` 和 `Complete job`，约 4 秒，没有任何检查步骤执行。
- `merge_group` 的 PR 策略（队列里每个 PR 的关联工单与受保护文件）由独立的 `.github/workflows/merge-group-guard.yml`（检查名 `guard`）在只检出主干的信任根上执行，与 `ci.yml` 的 `pr-guard` 无关；本单不改它，也不改 `secrets.yml`。

所以把这两个任务改成 job 级 `if` 直接跳过，**减掉的只是 2 台空转机器和 `pr-guard` 的排队阻塞，没有减掉任何一项检查**。

## 定了什么

### 1. `ci.yml`（本单代码改动）

- `pr-guard` 加 job 级 `if: github.event_name == 'pull_request'`；`bug-regression` 加 job 级 `if: github.event_name == 'pull_request' && needs.pr-guard.outputs.is_bug == 'true'`。#1410 起，`bug-regression` 和 `test-e2e` 的条件末尾都再加 `&& !github.event.pull_request.draft`，草稿下跳过；`pull_request` 的触发类型在原有三种之外多了 `ready_for_review`（#1606 去掉了 `edited`，见「草稿 PR 不跑浏览器测试」）。#1606 起改 PR 正文改由 `sync-pr-edit-ci.yml` 按需重跑 `ci.yml`；外部分支 PR 权限只读，重跑与留言都会失败，但 `merge-group-guard.yml` 会在 PR 关联 bug 单时核实头提交最新一遍 `ci.yml` 的 `bug-regression` 已 `success`（查不到、没跑完或被跳过一律拦住），确保不会带病合入。
- `test-unit`、`test-integration`、`test-e2e` 保留 `needs: [pr-guard]`，加 job 级 `if: always() && !cancelled() && github.event_name != 'push' && (github.event_name != 'pull_request' || needs.pr-guard.result == 'success')`（其中 `github.event_name != 'push'` 是 #1344 加的，`static` 也加了 `if: github.event_name != 'push'`）：PR 下仍必须等 `pr-guard` 成功（失败、取消、跳过都不放行）；`merge_group` 下 `pr-guard` 被跳过，测试任务与 `static` 同时从 +0 分钟启动；`push(main)` 下这三个任务和 `static` 都跳过，只跑 `warm-cache`（#1344 改，见「合进主干只留缓存」）。`always()` 只是为了让任务在上游被跳过时仍能运行，会连「运行已被取消」也放过，所以必须再加 `!cancelled()`：运行被人工或后续的僵尸清理取消后，不再起新的 10 个测试任务（6 个 `e2e` 分片加 `unit`、`integration` 各 2 片）。`check` 的 `if: always()` 不变，取消时它照跑并判红。
- `check` 保持 `if: always()`、`needs` 直接列出其余全部任务，判定改成按事件严格 fail-closed：

  | 任务 | `pull_request` | `pull_request` 且 `is_bug` 为 `true` | `pull_request` 草稿（#1410 加，`check` 一律红） | `merge_group` | `push(main)`（#1344 改） |
  | :- | :- | :- | :- | :- | :- |
  | `static`、`test-unit`、`test-integration` | 必须 `success` | 必须 `success` | 必须 `success` | 必须 `success` | 必须 `skipped` |
  | `test-e2e` | 必须 `success` | 必须 `success` | 必须 `skipped` | 必须 `success` | 必须 `skipped` |
  | `pr-guard` | 必须 `success` | 必须 `success` | 必须 `success` | 必须 `skipped` | 必须 `skipped` |
  | `bug-regression` | 必须 `skipped` | 必须 `success` | 必须 `skipped` | 必须 `skipped` | 必须 `skipped` |
  | `warm-cache`（#1344 加） | 必须 `skipped` | 必须 `skipped` | 必须 `skipped` | 必须 `skipped` | 必须 `success` |

  凡不等于上表要求的结果（含该跳过却成功、该成功却被跳过）一律判红；`needs` 里出现表外任务也判红。`pull_request` 下还要求 `pr-guard` 输出的 `is_bug` 必须恰好是 `true` 或 `false`，缺失、为空或别的值一律判红，堵住输出异常时 bug PR 被当成非 bug PR 而绕过 `bug-regression` 的缝隙。#1410 起，草稿与否也按同样的办法核：`github.event.pull_request.draft` 不是恰好 `true` 或 `false` 就判红，不当成正式 PR。
- 顶层 `concurrency`：同一 PR 的 `pull_request` 按 PR 号分组、`cancel-in-progress` 为 `true`（新推送取消旧运行）；`merge_group` 与 `push` 的 `cancel-in-progress` 为 `false`，组名带事件名、`ref` 和提交号，按各自 ref 隔离。组名里带提交号是有意的：`cancel-in-progress: false` 时同组只允许 1 个运行加 1 个排队，新的排队运行会替换旧的排队运行（[官方文档](https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/control-the-concurrency-of-workflows-and-jobs)），连推两次 `main` 会让前一次的主干验证悄悄消失；每个提交单独成组就不会被替换。主干那一遍后来改为只存缓存，分组规则不变（#1344 改）。
- #1770 起 `test-unit` 和 `test-integration` 各拆成 2 片并行（`strategy.matrix` 加 vitest 的 `--shard`，写法同 `test-e2e`）：单机跑快顶到 10 分钟时限，时限不放宽。任务名仍是这两个，GitHub 上每片显示成 `test-unit (1)`、`test-unit (2)` 这样；`check` 要两片都过。`ci.yml` 在 `merge_group` 上从 10 个任务变成 12 个。
- 所有第三方 action 仍钉 40 位提交号；超时上限不变（`check` ≤ 5 分钟，其余 ≤ 15 分钟）。

### 2. 守卫测试与模拟器同步（不放松）

`workflows.ci-parallel.acceptance.e2e.test.ts` 的 `check` 判红测试改成按触发给出「要求的结果」，对每个上游任务的每个**不等于要求**的结果都必须判红（比原来「非 success 判红」更严）；`ci-workflow-jobs.e2e-helper.ts` 里模拟 `check` 时只在 `pr-guard` 结果为 `success` 时才带上 PR 守卫的模拟输出，模拟整份工作流时按上游是否真被激活传递 `skipped` 或 `success`；另补两条测试：运行被取消时三个测试任务的 job 级 `if` 为假、`is_bug` 异常时 `check` 判红；`workflows.merge-queue.acceptance.integration.test.ts` 只允许 `pr-guard` / `bug-regression` 这两个本身不带任何必过脚本的任务在 `merge_group` 下被 job 级 `if` 跳过，必过脚本是否仍被别的任务照跑由原有的逐脚本覆盖检查兜底。预写验收测试 `workflows.merge-queue-speedup.e2e.test.ts` 不改。#1344 起，`push(main)` 下要求的结果改成只有 `warm-cache` 必须 `success`、其余必须 `skipped`，由 `workflows.main-warm-cache.e2e.test.ts` 和上面几份测试一起核；`merge_group` 下允许被 job 级 `if` 跳过的任务多了一个 `warm-cache`，它同样不得带任何必过脚本。

### 3. 配套（拆为别的小单，不在本单）

- Ruleset `max_entries_to_build`：当时 20 台检查机下方案 A 定为由 5 改为 2；后来升到 60 台检查机（照决定第 157 条），现行同时跑几组以仓库 Ruleset `main-merge-queue`（ID `29958705`）实际设置为准，不抄死数（查看方式见文首与「正式上线与一键回退」）。
- 僵尸 `merge_group` 运行自动清理：#1104 已由 PR #1112 合入主干（新增 `merge-queue-cancel-stale.yml`），不在本单。
- 偶发失败自动台账与自动开单：独立小单。
- 合入后连续 50 次合并检查的中位、平均、P90 与被偶发失败踢出队列的比例，在母单 #1096 验收。

## 改动前后对照：检查与测试一条不少

改动前基线取绿运行 `#50754817231`；改动后由 `workflows.merge-queue-speedup.e2e.test.ts` 与 `workflows.ci-parallel.acceptance.e2e.test.ts` 在 `push-main`、`pr-normal`、`pr-check-adjustment`、`merge-group` 四种触发下逐项核对。#1344 起，下表说的是 PR 和合并队列：`push(main)` 不再重跑，它测的是合并队列里刚全绿的同一个提交。

| 项目 | 改动前 | 改动后 |
| :- | :- | :- |
| 15 项静态检查（`typecheck`、`lint`、`check:decisions`、`check:openapi`、`check:layout`、`check:deps`、`check:dup`、`check:unused`、`check:stopgap`、`check:adr`、`check:glossary`、`check:i18n`、`check:docs`、`check:workflows`、`check:style-tokens`） | `static` 任务全跑 | 同，一项不少 |
| git hooks 核对（`core.hooksPath` 为 `.githooks`） | `static` 与 3 个测试任务各核对 | 同 |
| `unit` | 717 文件 / 5,283 条 | 717 文件 / 5,283 条 |
| `integration` | 188 文件 / 1,098 条 | 188 文件 / 1,098 条 |
| `e2e`（6 分片） | 298 文件 / 1,583 条 | 298 文件 / 1,583 条 |
| 测试合计 | 1,203 文件 / 7,964 条 | 1,203 文件 / 7,964 条 |
| `gitleaks`（`secrets.yml`，全历史扫描） | 照跑 | 不动 |
| `guard`（`merge-group-guard.yml`，只读核对 `ALLGREEN` 与 PR 策略） | 照跑 | 不动 |
| PR 防改松与 bug 回归（`sync-base-config`、`pnpm install --frozen-lockfile --force`、`check-bug-regression.ts`） | 照跑 | 照跑；`merge_group` / `push` 上本来就不跑 |
| `check:decisions` / `check:glossary` 比较基准 | 不变 | 不变 |

没有任何一条测试被挪到「只在别处跑」「抽样跑」或「跳过」，也没有带放松参数。#1344 起 `push(main)` 那一遍重复的不再跑，PR 和合并队列要跑的仍一条不少，这句话对它们照旧成立。#1410 起，这里的 PR 指正式 PR：草稿先不跑浏览器那一类，转成正式时补跑全套，没补跑的进不了合并队列。#1654 起还有一个例外：改动全是真实文档时，三类测试只跑会读真实文档的那组（见「纯文档走轻量检查」）。

## 合进主干只留缓存（#1344）

照决定第 135 条。合进主干那一遍不再跑静态检查和三类测试，只跑 `warm-cache`：装依赖、装浏览器，把两份缓存存在主干上。

**为什么能停。** 它测的是合并队列里刚全绿的同一个提交。从 2026-12-19 06:15 到 2026-12-23 07:16（UTC），主干跑完的 166 遍，提交全都在合并队列里绿过；其中红了 22 遍，那些提交在队列里也都绿过，没有一遍可能是新问题。检查机不够用，这一遍白占着。

**谁在用主干那一遍的结果。** 逐个核过，没有人靠它放行：

| 谁 | 用的是什么 | 结论 |
| :- | :- | :- |
| 发版（`release.yml`） | 核标签指的提交在不在主干上，加固定公钥和发版序号 | 不看检查结果 |
| 清理过期运行（`merge-queue-cancel-stale.yml`） | 只处理 `merge_group` 的运行 | 不受影响 |
| 偶发台账（`merge-queue-flaky-ledger.yml`） | 只认 `merge_group` 且失败的运行 | 不受影响 |
| 改标签重跑（`sync-issue-label-ci.yml`） | 只重跑 PR 触发的运行 | 不受影响 |
| 合并队列和必过检查 | 看 PR 和队列分支上的 `check`、`gitleaks`、`guard` | 不看主干 |
| 看板的 CI 页 | 列正在跑、在排队的和最近 10 次运行 | 只显示，不拿来放行 |
| 看板的合入判断 | 看 PR 头那个提交的检查 | 不受影响 |
| 装和升级 | 认盖过章的发版和校验和 | 不看检查结果 |
| 仓库外的开发用偶发记账程序 | 把「红在主干上」当作偶发的一个来源 | 少一个来源，不断：「同一提交又红又绿」和队列台账照记 |

**缓存为什么要留。** GitHub 只让一个分支取自己、基准分支和默认分支的缓存。主干不存，每个新 PR、每个队列分支都要重新下载。所以 `warm-cache` 的机器、pnpm 缓存参数、浏览器缓存的位置和键跟 `test-e2e` 一字不差，由测试核。

**前提。** 主干只能经合并队列进，Ruleset 里没有绕过者。以后要是加了绕过者，直接推上主干的提交就没有任何测试兜底，得先把这一件退回。

**怎么退回。** `git revert` #1344 的实现和它的验收测试，走正常 PR 与合并队列合入；退回后合进主干恢复跑静态检查和三类测试，`warm-cache` 去掉，缓存由原来的任务存。#1410 合入后，要退这一件得先退 #1410，两件改了同几行，只退这一件会冲突；要退回 #1107 的工作流改动，得先退这两件（#1410 改）。

## 草稿 PR 不跑浏览器测试（#1410）

照决定第 135 条。草稿 PR 跳过 `test-e2e` 和 `bug-regression`，静态、单元、集成照跑；转成正式（`ready_for_review`）自动跑一遍全套。合并队列不分草稿，照旧跑全套。

**草稿的 `check` 为什么一律红。** 照 GitHub 文档，必过检查要在最新提交上通过，被跳过（`skipped`）也算通过，而且只看每个工作流最新的一组结果（原文 “only evaluate the latest check suite for each workflow”，见 [Troubleshooting required status checks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks)，2026-12-22 查阅）。转正式不产生新提交，所以从点「转正式」到新一遍建出来之间，最新的一组还是草稿那遍：它要是绿的或跳过的，没跑过全套的提交就能进合并队列。判红就没有这个空档。同一个提交先红后绿能正常合入，#993 有先例。判红时的报错写明：这是草稿、转正式会自动跑全套、不要重跑这一遍（重跑沿用旧事件，永远按草稿算）；已经转了正式还看到这条，就关掉再打开。给草稿关联的工单改 `bug`、`check-adjustment` 标签，会自动重跑草稿那遍，结果还是红。

**什么时候省，什么时候反而多花。** 全套约 42 分钟机器时间，草稿那遍约 13 分钟（减去浏览器的 29 分钟）。转正式要再跑一遍全套，静态、单元、集成会重复，所以推两次以上才省；只打算推一次的，直接开正式 PR：

| 草稿推几次再转正式 | 以前（分钟） | 现在（分钟） | 差 |
| -: | -: | -: | -: |
| 1 | 42 | 55 | 多花 13 |
| 2 | 84 | 68 | 省 16 |
| 3 | 126 | 81 | 省 45 |

**怎么退回。** `git revert` #1410 的实现和它的验收测试，走正常 PR 与合并队列合入，不依赖别的（#1654 合入后要先退 #1654）；退回后草稿恢复跑全套，`check` 按结果判。已经开着的草稿要推一次新提交，或关掉再打开，才有新的一遍。

## 纯文档走轻量检查（#1654）

照决定第 135 条。改动全是真实文档时，静态检查照旧全跑（含核对仓库外脚本引用那一项），三类测试只跑会读真实文档的那组，都只在第 1 片跑、其余片判完就结束。任务名、检查名、超时上限和 `check` 的判法都不变；在任务里跳过，不按路径跳过整个工作流。

**怎么判。** 三个测试任务各自在装依赖之前跑 `tools/testing/runner-isolation/decide-test-scope.ts`：PR 比合并基准到事件里的头提交（`pull_request.head.sha`，不用现查的），合并队列比 `merge_group.base_sha` 到 `head_sha`。什么算真实文档只认 `real-docs-paths.ts`，哪些测试读文档只认 `doc-reading-tests.ts`（#1265），不另写名单。改名、删除按新旧两个路径都算。下面任一种都跑全套：

- PR 的目标分支不是默认分支（按大小写区分）。必过检查只看同一提交上最新的一组结果，不然对别的分支另开一张小 PR 就能借到轻量的绿。
- `pr-guard` 现查到的头已经不是事件里的头（多见于重跑旧的一遍）。合并基准是按现在的目标和头算的，目标和头都变过时，基准可能正好落在带代码的提交之后，不拦就会判成纯文档。
- 空改动、基准不是头的祖先、有软链接或别的非普通文件、比不出来、缺参数。
- 判范围的输出不是恰好 `docs`。

读文档的测试列不出来或一个都没有，任务判红。

**每种情况跑什么。** 表里的「纯文档」指判范围的输出是 `docs`；上面任一种跑全套的情况，改的全是文档也按「改了代码」那一行算。纯文档时三类测试都只有第 1 片真跑测试。

| 情况 | `pr-guard` | `static` | `test-unit`、`test-integration`（各 2 片） | `test-e2e`（8 片） | `bug-regression` | `warm-cache` | `check` |
| :- | :- | :- | :- | :- | :- | :- | :- |
| PR 草稿，改了代码 | 跑 | 跑 | 全跑 | 跳过 | 跳过 | 跳过 | **一律红** |
| PR 草稿，纯文档 | 跑 | 跑 | 只跑读文档的 | 跳过 | 跳过 | 跳过 | **一律红** |
| PR 正式，改了代码 | 跑 | 跑 | 全跑 | 全跑 | 是 bug 单才跑 | 跳过 | 该跑的全过、该跳的跳过才绿 |
| PR 正式，纯文档 | 跑 | 跑 | 只跑读文档的 | 只跑读文档的 | 是 bug 单才跑 | 跳过 | 同上 |
| 合并队列，有代码 | 跳过 | 跑 | 全跑 | 全跑 | 跳过 | 跳过 | 同上 |
| 合并队列，纯文档 | 跳过 | 跑 | 只跑读文档的 | 只跑读文档的 | 跳过 | 跳过 | 同上 |
| 合进主干 | 跳过 | 跳过 | 跳过 | 跳过 | 跳过 | 跑 | 缓存任务过、其余都跳过才绿 |

**不保证一个不漏。** 认的那一步只看测试文件和它引到的夹具；跑测试时的核对只管测试进程和它起的 Node 子进程，git、bash 这类非 Node 子进程读文档管不到。这几种要在测试文件里写一行 `// @reads-real-docs: <为什么>`。

**省的是检查机，不是等的时间。** 读文档的 `e2e` 都在第 1 片跑。以下是估计，不是实测：拿 2026-12-23 三遍全绿合并队列运行里各文件的耗时折算（文件并行约 2.7 倍，加装依赖等约半分钟），第 1 片约 6.5 分钟，跟改代码时最慢的一片（约 6 分钟）差不多，上限仍是 12 分钟。当时还没进那几遍运行的 4 个文件按本机耗时另加。名单变长时要留意。

**已知的小缺口。** 分了片的任务每一片各判各的。要是第 1 片的 git 恰好出错、退到跑全套，它只跑自己那一份（`e2e` 八分之一，单元、集成一半），其余几片判成纯文档、什么都不跑，`check` 仍是绿的，会漏跑一部分读文档的测试。不会放过代码改动（别的片已经判出全是文档），几率很低，加前置任务来堵又要多排一次队，所以不补。

**怎么退回。** `git revert` #1654 的实现和它的验收测试，走正常 PR 与合并队列合入，退回后纯文档恢复跑全套。要退 #1410 或 #1344，得先退本单：改了同几处，只退它们会冲突。#1654 还在时不能退 #1265，它要用那两份程序。

## 现行检查机限制核对（60 台）

对着 `.github/workflows/` 核了一遍本页提过的各项限制（照决定第 157 条，组织升到 Team 套餐、并发检查机从 20 台变成 60 台）：

| 限制 | 现行状态 | 说明 |
| :- | :- | :- |
| 合并队列同时检查张数（`max_entries_to_build`） | **已随 60 台放宽** | 现行值以仓库 Ruleset `main-merge-queue`（ID `29958705`）实际设置为准，不抄死数（查看方式见文首与「正式上线与一键回退」），`grouping_strategy=ALLGREEN` |
| 合进主干只留 `warm-cache`（#1344） | **还在** | `.github/workflows/ci.yml` 中 `static` 与三类测试仍带 `github.event_name != 'push'`；照决定第 157 条，第 135 条少跑的那几处不变 |
| 草稿 PR 不跑 `test-e2e` 和 `bug-regression`（#1410） | **还在** | `.github/workflows/ci.yml` 中两处仍带 `&& !github.event.pull_request.draft`，草稿下 `check` 一律判红；照决定第 157 条不变 |
| 纯文档只跑读文档的那组测试（#1654） | **还在** | `.github/workflows/ci.yml` 中三类测试仍跑 `decide-test-scope.ts` / `doc-reading-tests.ts`，仅第 1 片运行；照决定第 157 条不变 |
| `pull_request` 并发去重（#1107）与僵尸 `merge_group` 清理（#1104） | **还在** | `ci.yml` 顶层 `concurrency` 仍取消同 PR 旧运行，`merge-queue-cancel-stale.yml` 仍取消失效队列运行；这两样本来就是去掉浪费，不是临时凑合 |
| `merge_group` / `push` 跳过 `pr-guard` 和 `bug-regression`（#1107） | **还在** | `ci.yml` 中两处仍带 job 级 `if`；这两项在非 PR 事件下本来就是空转 |
| `test-unit` / `test-integration` 各拆 2 片（#1770）、`test-e2e` 8 片（#617 先拆 6 片，#2078 加到 8 片） | **还在** | 单元、集成是单机快顶到 10 分钟时限才拆的，`e2e` 分片是为提速，都跟并发上限无关；每组 16 个任务（`ci.yml` 14 + `gitleaks` + `guard`），同时开几组以仓库 Ruleset `main-merge-queue` 实际设置为准，总任务数超出 60 台的部分短暂排队 |

## 考虑过的做法

先排除（不再比较）：

- **精简检查集、按改动范围抽样跑测试**：违背决定第 103 条「该测的一样不少」。代码改动仍然如此；纯文档是唯一的例外（#1654，决定第 135 条），受影响的只有读文档的测试，由程序认、跑测试时再核。
- **把 `ALLGREEN` 改成 `HEADGREEN`**：前排条目失败时后排仍会合入，会让 `merge-group-guard` 的「队列里每个 PR 都过策略」这条安全不变量失效。
- **迁到自托管 `ng-ci` 机器**：公开仓库受组织策略拒绝，且只有 5 个节点。
- **缩减 `secrets.yml` 扫描范围**：触及防泄露红线，且不是关键路径瓶颈（真在跑中位约 5.3 分钟）。

可比较的三种：

| 维度 | 方案 A（选这个）：`max_entries_to_build` 5→2 + 僵尸清理 + 去空转与 PR 并发去重 + 偶发台账 | 方案 B：`max_entries_to_build` 5→1，其余同 A | 方案 C：不改 Ruleset，把任务合并成少而大的任务 |
| :- | :- | :- | :- |
| 预期合并检查中位 | 约 8–11 分钟（P90 约 12–14 分钟），估计值，合入后用 50 次实测验收 | 约 6–9 分钟（P90 约 9–11 分钟） | 约 18–25 分钟，达不到 16 分钟目标 |
| 预期吞吐 | 约 12–15 个 PR/小时 | 约 7–9 个 PR/小时 | 约 5–8 个 PR/小时 |
| 并发占用 | 每组 12 个任务（`ci.yml` 10 个 + `gitleaks` + `guard`），2 组共 24 个，略超 20 台上限，超出的短暂排队 | 1 组 12 个任务，留约 8 台给 PR 的 CI | 同现状（每组 14 个），5 组共 70 个，仍会级联作废 4 组 |
| 回退 | 一条 `gh api` 调回 5，或降到 1 | 同 | `git revert` |

上表是 #1107 定方案时的数。#1770 把单元、集成各拆成 2 片后，每组是 14 个任务（`ci.yml` 12 个 + `gitleaks` + `guard`）；当时 20 台检查机下按 2 组算共 28 个，超出上限的部分排队。升到 60 台后（决定第 157 条），同时开几组以仓库 Ruleset 实际设置为准，不再抄死数。

选 A 的理由：1 组构建的吞吐不到 A 的 60%，而二十多个 PR 排队的现状更怕吞吐不够；A 的 2 组（共 24 个任务）基本占满并发池又不至于堆叠 5 组造成级联作废；若合入后观测到并发抖动偏高，可一条命令降到 1 兜底。方案 C 把单任务拉长到 10 分钟以上再叠排队，目标达不到，且合并任务会让失败定位变差。

公开出处（2026-12-21 查阅，用之前请按日期再核实）：

- 管理合并队列（`max_entries_to_build`、`ALLGREEN` 与 `HEADGREEN`）：https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
- 触发工作流的事件（`merge_group` 只有 `checks_requested`）：https://docs.github.com/en/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows
- 用量限制（免费计划公开仓库 20 个并发 Linux 机器）：https://docs.github.com/en/actions/administering-github-actions/usage-limits-billing-and-administration
- 控制工作流与任务的并发（`concurrency`、`cancel-in-progress`）：https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/control-the-concurrency-of-workflows-and-jobs

## 正式上线与一键回退

上线分两步，**两步都可以单独回退**：

1. **合入本单的 `ci.yml` 与测试改动**（走合并队列，经审查与验收）。
2. **改远端 Ruleset**（ID `29958705`，名称 `main-merge-queue`）：改之前必须先把现值存档，改之后立即读回核对。Ruleset 的更新接口会整体替换 `rules`，所以回退命令必须带上全部规则，不能只传 `max_entries_to_build`。改动前的现值（2026-12-21 读取）：`max_entries_to_build` 为 5，`max_entries_to_merge` 为 5，`min_entries_to_merge` 为 1，`min_entries_to_merge_wait_minutes` 为 1，`merge_method` 为 `REBASE`，`grouping_strategy` 为 `ALLGREEN`，`check_response_timeout_minutes` 为 60，必过检查为 `check`、`gitleaks`、`guard`，无绕过者。

改动前先存档（存到仓库之外的位置，文件名随意，下文用 `ruleset-before.json`）：

```sh
gh api repos/ng-organization/orca-board/rulesets/29958705 > ruleset-before.json
```

改为 2（方案 A）：

```sh
jq '{name,target,enforcement,conditions,bypass_actors,rules: (.rules | map(if .type=="merge_queue" then .parameters.max_entries_to_build=2 else . end))}' ruleset-before.json \
  | gh api -X PUT repos/ng-organization/orca-board/rulesets/29958705 --input -
```

**一键回退到原值 5**（用存档，其余字段原样带回）：

```sh
jq '{name,target,enforcement,conditions,bypass_actors,rules: (.rules | map(if .type=="merge_queue" then .parameters.max_entries_to_build=5 else . end))}' ruleset-before.json \
  | gh api -X PUT repos/ng-organization/orca-board/rulesets/29958705 --input -
```

**应急降到 1**（并发抖动偏高或队列异常时，把 `max_entries_to_build` 降为串行）。应急时远端可能已被人改过别的参数，所以不用旧存档，而是现拉现改：

```sh
gh api repos/ng-organization/orca-board/rulesets/29958705 \
  | jq '{name,target,enforcement,conditions,bypass_actors,rules: (.rules | map(if .type=="merge_queue" then .parameters.max_entries_to_build=1 else . end))}' \
  | gh api -X PUT repos/ng-organization/orca-board/rulesets/29958705 --input -
```

每次改完读回核对：`gh api repos/ng-organization/orca-board/rulesets/29958705 --jq '.rules[] | select(.type=="merge_queue") | .parameters.max_entries_to_build'`。

**回退工作流改动**：`git revert <本单合入的提交>`，走正常 PR 与合并队列合入；回退后 `pr-guard` 与 `bug-regression` 恢复在所有事件下运行（只是恢复空转，检查没有变化），`check` 恢复为「全部上游必须 `success`」。工作流回退与 Ruleset 回退互不依赖，可任意先后。

回退触发条件（任一出现就先回退、再查原因）：合入后连续出现 `check` 在应当通过时被判红；合并检查中位反而变长；队列里出现应被拦住的 PR 被放行（这一条同时提醒交办人）。

## 后果

- 好处：合并队列单组由 14 个任务降到 12 个（`ci.yml` 由 12 个降到 10 个）、测试任务不再等 `pr-guard`；同一 PR 的旧运行被取消，少抢机器。
- 代价与风险：`check` 的判定变复杂，所以由程序守死（四种触发 × 每个任务 × 每种非要求结果都必须判红，见 `workflows.merge-queue-speedup.e2e.test.ts`）；`concurrency` 取消同 PR 的旧运行后，PR 页面上旧运行显示为已取消，属预期。
- 验收：合入并改 Ruleset 后，取连续 50 次合并检查，报中位、平均、P90 与被偶发失败踢出队列的比例，对照本页基线，在 #1096 记录；未达 16 分钟以内则按本页回退办法处理并另开单。
