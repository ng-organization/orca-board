# 界面文字规范

照决定第 84 条，新增或修改看板、命令工具与报错文字（`packages/i18n/zh-CN/` 与 `packages/i18n/en/`）前，先按本页逐条核对。

## 核心规则

1. **交办人定过的词优先不动**：`docs/decisions.md` 已定的词（如六个状态词、排队中）和 `docs/design/ui-v2/README.md` 定稿的说法（如很久没用、撤掉）原样保留，其余文字向它们看齐；`GLOSSARY.md` 的正式词与禁用词照守。
   - 正例：`待查看`、`很久没用`、`撤掉`、`排队中`
   - 反例：把 `待查看` 改成 `未读`，或把 `撤掉` 改成 `移除`
2. **只写事实，不拟人、不逐字直译**：状态写对象本身所处的状态，不写谁做了什么，不用「它、他」指代程序，句尾不带「了、呢、啦、吧」，不照英文词序生搬硬译。
   - 正例：`已读`、`暂无 CI 运行记录`、`接口命令`、`这个 AI 已停下`
   - 反例：`它读到了`、`没有 CI 运行`、`清单生成的命令`、`这个 AI 已经停下来了。`
3. **状态和动作同一个词根**：同一概念的状态标签与触发动作共用同一个词根，不跨词混搭。
   - 正例：状态 `待查看` 对应动作 `标为已查看`；状态 `置顶` 对应动作 `取消置顶`
   - 反例：状态叫 `待查看`，动作写成 `标为看过`
4. **状态标签与进行态固定构词**：做完用「已 X」（或定稿词 `完成`）；短状态和无宾语进行态统一用「X 中」（带省略号时为 `X 中…`）；带宾语的进行态提示统一用「正在 + 动宾…」，不混用两套句式，也不用口语「正在跑」「最近跑完」。
   - 正例：`处理中`、`排队中`、`运行中`、`最近完成`、`配对中…`、`撤掉中…`、`上传中…`、`正在读取对话…`、`正在生成配对码…`
   - 反例：`正在跑`、`最近跑完`、无宾语却写成 `正在配对…`（与 `上传中…` 混用）
5. **按钮用动词加必要对象，表头统一用名词**：按钮一眼看清点下去执行什么动作、不玩梗；同类列表表头统一用名词，不用口语问句。
   - 正例：按钮 `重新生成配对码`、`确认撤掉`；表头 `来源`、`时长`、`动态`
   - 反例：按钮 `再来一个`；表头 `哪家`、`多久`、`在干什么`
6. **同一件事跨端只用一个词**：看板、命令工具帮助与报错共用同一张核心词表，不混用同义词。
   - 正例：看板、命令工具与报错统一用 `撤掉`
   - 反例：看板写 `撤掉`，命令工具和报错写 `撤销`
7. **短标签去掉多余修饰**：删掉上下文已经交代清楚的定语和冗余副词。
   - 正例：`已连接`、`本机`
   - 反例：`已实时连接`、`当前本机设备`
8. **称呼与指代统一**：对交办人统一称「你」（不用「您」）；指代 AI 统一用「这个 AI」（不混用「该 AI」「它」）；指代电脑统一用「对应电脑」（本机除外，不混用「那台电脑」「目标电脑」）。
   - 正例：`重开这个 AI 即可恢复报状态`、`对应电脑连不上`
   - 反例：`该 AI 未挂载单次钩子`、`那台电脑连不上`、`看不出它是不是在等你`
9. **标点、空格与单位统一**：中英文之间、中文与数字之间留半角空格；省略号中英两份词典统一用 `…` 不用 `...`；标签、表头、单句短提示与空状态末尾不加句号，多句正文与完整报错建议句加句号；容量单位统一用 `MiB`。
   - 正例：`单张图片不能超过 8 MiB`、`配对中…`、`暂无 CI 运行记录`
   - 反例：`单张图片不能超过 8 MB。`、`正在配对...`、`没有正文说明。`

## 核心词表

| 场景 / 概念 | 中文定词 | 英文对应 | 说明与禁用混写 |
| --- | --- | --- | --- |
| AI 六个状态词 | `处理中` / `等你` / `待查看` / `完成` / `出错` / `未知` | `Processing` / `Waiting` / `To review` / `Done` / `Error` / `Unknown` | 交办人定词（决定第 74 条、`GLOSSARY.md`），不动 |
| 等你细分状态 | `等你 · 要批准` / `等你 · 要回答` / `等你 · 要登录` | `Waiting · Approval` / `Waiting · Answer` / `Waiting · Login` | 读屏与悬停完整状态，不动 |
| 待查看与动作配对 | 状态 `待查看` / 动作 `标为已查看` | `To review` / `Mark as reviewed` | 状态与动作同词根（不用 `标为看过`） |
| 排队消息状态 | `排队中` | `Queued` | 交办人定词（决定第 76 条），不动 |
| 长期未用设备小标 | `很久没用` | `Inactive (30+ days)` | 样子说明定稿词（`docs/design/ui-v2/README.md`），不动 |
| 移除已配对设备 | `撤掉` / `确认撤掉` / `撤掉中…` | `Revoke` / `Confirm revoke` / `Revoking…` | 跨看板、命令工具、报错统一，不用 `撤销` |
| 置顶对话或终端 | `置顶` / `取消置顶` | `Pin` / `Unpin` | 交办人定词（决定第 75、93 条） |
| 叫停运行中的 AI | `叫停` / `确认叫停` / `叫停中…` | `Stop` / `Confirm stop` / `Stopping…` | 发送停止按键，不杀进程 |
| CI 运行分组 | `排队中` / `运行中` / `最近完成` / `卡住` | `Queued` / `In progress` / `Recently completed` / `Stuck` | 不用 `正在跑`、`最近跑完` |
| 重新获取配对码 | `重新生成配对码` | `Regenerate code` | 动词加对象，不用 `再来一个` |
| AI 列表表头 | `AI` / `来源` / `状态` / `时长` / `动态` | `AI` / `Provider` / `Status` / `Duration` / `Activity` | 统一用名词，不用口语问句 |
| 称呼交办人 | `你` | `You` | 不用 `您` |
| 指代 AI | `这个 AI` | `this AI` / `this agent` | 不用 `该 AI`、`目标 AI`、`它` |
| 指代所在或远端电脑 | `对应电脑`（本机标 `本机`） | `Target machine` / `Machine`（`This device`） | 不用 `那台电脑`、`目标电脑` |
| 工作组、席位与设备核对命令 | `工作组` / `席位` / `工作副本` / `本机标签` / `核对对应电脑的工作组运行环境` | `work group` / `slot` / `worktree` / `local label` / `Run work group readiness checks on a target machine` | `device` 摘要保留前缀并结尾写 `（ls、revoke、check）`；汇报失败报错保留并提示 `标签` / `label` |
| 二进制容量与省略号 | `8 MiB`、`…` | `8 MiB`、`…` | 不用 `MB`，不用三个英文句点 `...` |
| 团队角色 | `对接` / `调度` / `负责人` / `工人` / `审查` / `验收` | `Liaison` / `Dispatcher` / `Lead` / `Worker` / `Reviewer` / `Verifier` | 对应 `board.team_role_*`，用于列表行、对话页与读屏 |
| 旁活角色 | `调研` / `独立审查` / `原型` | `Researcher` / `Side reviewer` / `Prototyper` | 对应 `board.team_role_*`，仅用于显示与读屏，不参与工作组父子归属 |
| 「等你定」页的三个页签 | `要回答` / `要操作` / `已处理` | `Answer` / `Action` / `Handled` | 页签名，不跟状态词 `等你`、`完成` 混写 |
| 先不处理，到时候再提 | `延后` / `已延后` / `取消延后` | `Snooze` / `Snoozed` / `Unsnooze` | 状态与动作同词根 |
| 在别处已经答了、做了 | `标为已回答` / `标为已完成` | `Mark as answered` / `Mark as done` | 与 `标为已查看` 同一构词（不用 `标为答过`） |
| 选项带的风险 | `产生费用` / `对外发送` / `无法恢复` | `Costs money` / `Sent externally` / `Irreversible` | 只写后果本身，不用口语 |
| 空状态 | `暂无 X` | `No X` | 末尾不加句号，不用 `没有 X` |

## 批准卡原文露不全时的提示

批准卡原文框未滚动时露不满 4 整行（正文本来不到 4 行则未整段露全）时，拿掉「允许」类按钮并按当前情形提示（照提示做完须真能批；若说明太长、原文框放到最高也露不满 4 行，一律用最后一句）：

| 情形 | 中文 | 英文 |
| --- | --- | --- |
| 手机横着 | `看不全原文，请竖过来再批，或回终端批` | `The full request is not visible. Rotate to portrait, or approve in its terminal.` |
| 键盘弹着（竖着） | `看不全原文，请收起键盘再批，或回终端批` | `The full request is not visible. Hide the keyboard, or approve in its terminal.` |
| 横着又弹着键盘 | `看不全原文，请收起键盘、竖过来再批，或回终端批` | `The full request is not visible. Hide the keyboard and rotate to portrait, or approve in its terminal.` |
| 电脑窗口拉得太矮 | `看不全原文，请把窗口拉高，或回终端批` | `The full request is not visible. Make the window taller, or approve in its terminal.` |
| 上面都不是（如平常竖屏但说明特别长） | `看不全原文，请回终端批` | `The full request is not visible. Approve in its terminal.` |

## 批准卡参数分项标签

非终端画面来源的批准卡按项分开排时（`packages/i18n/*/approval_fields.part.ts`）：

| 参数键 | 中文 | 英文 |
| --- | --- | --- |
| `file_path` | `文件` | `File` |
| `content` | `要写的内容` | `Content` |
| `old_string` | `旧内容` | `Old content` |
| `new_string` | `新内容` | `New content` |

## 一手资料依据

- [Ant Design 文案规范](https://ant.design/docs/spec/copywriting-cn)
- [微软简体中文本地化风格指南](https://aka.ms/chinese-simplified-styleguide)
- [Google 开发者文档风格指南：Anthropomorphism](https://developers.google.com/style/anthropomorphism)
- [Apple Human Interface Guidelines：Writing](https://developer.apple.com/design/human-interface-guidelines/writing)
- [中文文案排版指北](https://github.com/sparanoid/chinese-copywriting-guidelines)
