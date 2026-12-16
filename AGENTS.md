# orca-board

指挥一群 AI 编程助手干活的工具：每个人在自己的机器上装一套，指挥自己的 AI。底层用 herdr-core（`hc`），前后台都用 TypeScript。

已定的事见 `docs/decisions.md`，架构决定见 `docs/adr/`。进度和下一步看规划图（GitHub 工单 #5）和其中已被认领的单；正在跑的 AI 用 `hc ls` 查。没有单独的交接文档。

## 做事的规矩

- 没经交办人点头，不加任何功能，OrcBoard 有过的也一样；功能定下后，实现从零设计，不照 OrcBoard 的做法。见 [ADR 0002](docs/adr/0002-new-project-orcboard-as-reference.md)。
- 不打临时补丁，改东西按长期做法来。长期做法眼下做不了时怎么办，见 [ADR 0004](docs/adr/0004-no-stopgaps-rules-enforced-by-programs.md)。
- 修问题先复现：写一个用现在的代码会失败的测试，查清原因再改，改的是原因，同一类情况都要挡住。复现不了就不改代码，把试过什么、结果如何写在工单下。
- 规矩能用程序检查的，一律做成自动检查，不靠记性。
- 交办人定过的事只认 `docs/decisions.md`；工单和说明里只写「照决定第几条」，不转述交办人的话（第 66 条）。
- 交办人的话分成目标和做法：目标照收；做法至少跟一个别的方案比过再推荐。交办人坚持就照做，并记下反对意见。见 [ADR 0005](docs/adr/0005-goal-vs-approach.md)。
- 做新功能前先查别人做过没有：上网找类似的开源项目和文章，借鉴做法、逻辑和踩过的坑，出处记在工单下。要直接用别人的代码，先核对许可证。
- 每页 ADR 都要写「考虑过的做法」。
- 写界面文字、改 `packages/i18n` 词典前先读 `docs/ui-copy.md`（第 84 条）。
- 仓库是公开的。提交前和推送前的钩子必须开着：`git config core.hooksPath .githooks`。没装 gitleaks 就先跑 `tools/install-gitleaks.sh`；本机私人词配置怎么放，见 `docs/privacy-words.md`。
- 真机验证只走 `pnpm run verify:real`，不在工作目录里直接 `orca service install`、`orca serve`；用完跑 `--clean`。

## Agent skills

### Issue tracker

工单记在 GitHub Issues（公开仓库 ng-technology-llc/orca-board），用 `gh` 操作。See `docs/agents/issue-tracker.md`.

### Triage labels

默认五个标签：needs-triage、needs-info、ready-for-agent、ready-for-human、wontfix。See `docs/agents/triage-labels.md`.

### Domain docs

single-context：根目录一个 `GLOSSARY.md`，ADR 在 `docs/adr/`。See `docs/agents/domain.md`.
