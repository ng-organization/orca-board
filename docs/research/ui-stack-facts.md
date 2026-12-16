# 界面重做换组件库的事实核对（给 ADR 0025 用）

查询日期：2026-12-16（npm 发布时间按 UTC 09:22 算 14 天）。实测用的是临时目录里的最小工程，没放进仓库。

## 要点

1. **许可证都能拷**：Tailwind、Base UI、shadcn/ui 是 MIT，Vercel AI Elements 是 Apache-2.0，都能拷进 AGPL 的公开仓库自己改；要做的是拷进来的文件留原版权声明、Apache 的文件注明「改过」，仓库放一份第三方声明。
2. **版本都装得上**：按 14 天规定，现在能装 `tailwindcss` / `@tailwindcss/vite` 4.3.5、`@base-ui/react` 1.9.0，跟仓库的 React 19.3.1、Vite 8.3.8 配得上；我在临时目录照仓库的 pnpm 规定实装、实打包都过了。
3. **Base UI 早过 1.0**：1.0.0 在 2025-12-11 发，之后一年发了 10 个稳定版；包名已从 `@base-ui-components/react` 改成 `@base-ui/react`，旧名在 npm 上标了弃用。
4. **AI Elements 换了家**：Vercel 那套已宣布 2026 年 11 月底停更、并进 shadcn/ui；shadcn/ui 版是「拷代码、没有包」，Base UI、Radix、React Aria 三套都有，对话部件本身不引 AI SDK。
5. **样子图要的部件都有 Base UI 版可拷**：消息和气泡、对话滚动、操作记录折叠（Trace）、批准（Confirmation）、输入框（Prompt Input）、排队（Queue）；「⋯」菜单、抽屉、叫停确认直接用 Base UI 的 Menu、Drawer、AlertDialog。
6. **Tailwind v4 主题能直接接 tokens.css，但只能清一部分**：颜色、字体、圆角名字原样对上，字号、行高要改名。`--*: initial` 会连断点、字重、缓动一起清掉，要改成只清颜色、字号、字体、行高、圆角、阴影几个命名空间。间距用 4px 倍数，不定义带名字的间距：`--spacing-md` 会顶掉 `max-w-md`（都是实测，盲审后改）。
7. **检查程序主要补「方括号写法」**：自带的颜色、字号清掉以后，`p-[13px]`、`hover:p-[13px]`、`-m-[4px]`、`bg-[red]` 照样生效（实测），现有检查拦不住。要加查类名字符串和 CSS 里的 `@apply`，间距倍数也只放行看板那几档。
8. **合并类名有坑**：shadcn 用的 `cn` 和 tailwind-merge 都不认识看板自定义的名字。`cn("text-body text-text-primary")` 会把字号吃掉；`leading-*`、`rounded-*`、带名字的 `p-*` 两个都留，等于没合并（实测）。字号、行高、圆角、阴影的自定义名都要登记。
9. **体积**：Tailwind 不加 JS，CSS 实测 3.8 KB（gzip，71 个类）；Base UI 用 7 个常用部件 JS 多约 57 KB（gzip），单个部件 3–16 KB。
10. **对照**：同样一组部件 Radix 加 vaul 多 41 KB、React Aria 多 52 KB、Ark UI 多 61 KB；Radix 没有抽屉、常配的 vaul 作者已停更；React Aria 触屏和无障碍最讲究但没有带滑动关闭的抽屉；Ark 最重、shadcn 没有它的版本。

## 1. 许可证

| 东西 | 许可证 | 出处 |
|---|---|---|
| Tailwind CSS | MIT | https://github.com/tailwindlabs/tailwindcss （GitHub 识别为 MIT；npm `license: MIT`） |
| Base UI（`@base-ui/react`、`@base-ui/utils`） | MIT | https://github.com/mui/base-ui |
| shadcn/ui（含新版 AI Elements、`@shadcn/react`、`cn`） | MIT，`Copyright (c) 2023 shadcn` | https://github.com/shadcn-ui/ui/blob/main/LICENSE.md ，https://github.com/shadcn-ui/cn |
| Vercel AI Elements（老版） | Apache-2.0，`Copyright 2023 Vercel, Inc.` | https://github.com/vercel/ai-elements/blob/main/LICENSE （GitHub 显示 NOASSERTION，因为 LICENSE 只有 Apache 的短声明头；npm 写 Apache-2.0） |
| class-variance-authority（shadcn 部件常用） | Apache-2.0 | npm `class-variance-authority` 0.7.1 |
| 本仓库 | AGPL-3.0-only | 仓库根 `package.json`、`LICENSE` |

能不能拷进公开仓库自己改：

- **MIT**：能。条件只有一条：拷的代码里要带上原版权声明和许可文字（MIT 原文 "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software"）。FSF 说 MIT（Expat）跟 GPL 兼容：https://www.gnu.org/licenses/license-list.html#Expat
- **Apache-2.0**：能。条件（第 4 条）：附许可证全文；改过的文件要有醒目的「改过」说明；保留原版权、署名声明；有 NOTICE 文件要带上。vercel/ai-elements 和 shadcn-ui/ui 根目录都没有 NOTICE 文件（2026-12-16 看过）。原文：https://www.apache.org/licenses/LICENSE-2.0 。FSF 说 Apache-2.0 跟 GPLv3 兼容：https://www.gnu.org/licenses/license-list.html#apache2 ；FSF 这页没单独写跟 AGPLv3 的关系，**我推测**同样能并进 AGPL 项目（条款结构跟 GPLv3 一样，业内普遍这么做）。
- **只当依赖装的**（Tailwind、Base UI）：不拷代码，许可证随包走。Tailwind 打出来的 CSS 第一行自带 `/*! tailwindcss v4.3.5 | MIT License | https://tailwindcss.com */`（实测），保留即可。但 Vite 8 生产打包会把 JS 依赖里的许可证注释全部去掉（实测：打包后的 JS 里 `@license`、`Copyright`、`MIT` 一处都没有）。所以打进看板包的 React、Base UI 等，现在发版包里没有它们的声明，React 早就是这样，是已有的缺口。

建议的做法（结论，不改代码；盲审后改了位置和语言）：

1. 每个拷了代码或成段类名的文件，文件头用英文写来源仓库、路径、提交号、许可证、"modified"。看板源码现在没有中文注释（`apps/board/src` 非测试文件里 0 处）。`orca/no-chinese-in-source` 不查注释，但照惯例用英文。例：`// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/drawer.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.`
2. 第三方声明文件放 `docs/reference/third-party-notices.md`。根目录白名单（`tools/layout/layout-rules.ts` 第 10–28 行）没有它，`docs/` 下没有白名单。里面放 shadcn/ui 的 MIT 全文，加上打进看板包的依赖的许可证。发版包照 `NODE_LICENSE` 的做法（`tools/release/packaging/bundle.ts` 第 124–125 行）一起带上。
3. 这条能做成检查：`apps/board` 里带来源头的文件，来源必须在声明文件里登记过。

## 2. 版本和装得上

仓库规定：`pnpm-workspace.yaml` 里 `minimumReleaseAge: 20160`（14 天）、`strictPeerDependencies: true`、`saveExact: true`；pnpm 钉 12.22.0。看板现在用 React 19.3.1、Vite 8.3.8、`@vitejs/plugin-react` 6.3.0。查询时刻只能装 2026-12-02 09:22 UTC 以前发布的版本。数据来自 `https://registry.npmjs.org/<包名>`。

| 包 | 最新稳定版（发布日） | 现在能装的 | 对 React / Vite 的要求 | 许可证 |
|---|---|---|---|---|
| `tailwindcss` | 4.3.5（2026-11-06） | 4.3.5 | — | MIT |
| `@tailwindcss/vite` | 4.3.5（2026-11-06） | 4.3.5 | `vite ^5.2 \|\| ^6 \|\| ^7 \|\| ^8` | MIT |
| `@base-ui/react` | 1.9.0（2026-10-09） | 1.9.0 | `react ^17 \|\| ^18 \|\| ^19`；`date-fns`、`@date-fns/tz` 是可选的 | MIT |
| `@base-ui-components/react` | 已弃用（"Package was renamed to @base-ui/react"），最后是 1.0.0-rc.0 | 不用 | — | MIT |
| `@shadcn/react`（Message Scroller、Questionnaire 的无样式内核） | 0.3.1（2026-08-31） | 0.3.1 | `react >=19` | MIT |
| `cn`（shadcn 的合并类名工具） | 0.5.2（2026-11-02） | 0.5.2 | 无依赖 | MIT |
| `class-variance-authority` | 0.7.1（2024-11-26） | 0.7.1 | — | **Apache-2.0** |
| `tailwind-merge` | 3.7.3（2026-12-01 22:37 UTC） | 3.7.3 | 无对等依赖 | MIT |
| `clsx` | 2.1.1（2024-04-23） | 2.1.1 | — | MIT |
| `shadcn`（命令行） | 4.24.1（2026-12-04） | 4.23.1 | — | MIT |
| `ai-elements`（Vercel 老版的命令行，9 KB） | 1.9.1（2026-10-14） | 1.9.1 | — | Apache-2.0 |
| `eslint-plugin-better-tailwindcss`（可选，见第 4 节） | 4.12.0（2026-12-08） | 4.11.0 | `eslint ^7–^10`、`tailwindcss ^3.3 \|\| ^4.1.17` | MIT |
| `radix-ui`（对照） | 1.8.4（2026-12-07） | 1.8.1（2026-10-12） | `react ^16.8–^19` | MIT |
| `react-aria-components`（对照） | 1.23.0（2026-12-02 17:17 UTC） | 1.22.1；1.23.0 在 12-16 17:17 UTC 后满 14 天 | `react ^16.8–^19` | Apache-2.0 |
| `@ark-ui/react`（对照） | 5.40.3（2026-12-10） | 5.40.1 | `react >=18` | MIT |

实测（临时工程）：临时目录写上同样的 `minimumReleaseAge: 20160` 和 `strictPeerDependencies: true`，装 React 19.3.1、Vite 8.3.8、`@vitejs/plugin-react` 6.3.0、`tailwindcss`/`@tailwindcss/vite` 4.3.5、`@base-ui/react` 1.9.0，`pnpm install` 和 `vite build` 都过，没有对等依赖报错。本机 pnpm 是 12.14.0，仓库钉的是 12.22.0，**我推测**行为一样。

另外两件：

- Tailwind 的原生程序（`@tailwindcss/oxide`、`lightningcss`）按平台走可选依赖下载，包里没有 `install`/`postinstall` 脚本（看过 4.3.5 和 1.33.0 的 `package.json`），不用把它们加进「允许跑安装脚本」的名单。
- Base UI 的小版本里也有标 "Breaking change" 的条目，多是预览部件转正或改名（例：1.3.0 Drawer 转正、改导入路径；1.6.0 OTP Field 转正、改函数名）。出处：https://github.com/mui/base-ui/blob/master/CHANGELOG.md 。升级时要看更新记录。

## 3. AI Elements 实际是什么

### 3.1 现状：Vercel 老版停更，并进 shadcn/ui

- vercel/ai-elements 的 README 顶上写着："AI Elements is moving to shadcn/ui. This project will be deprecated at the end of November 2026 and replaced by AI Elements from shadcn/ui"。最后一次提交 2026-12-07（`6a8870c`）是「把文档站转到 ui.shadcn.com/docs/ai-elements」。仓库没存档，npm 上 `ai-elements` 还没标弃用。出处：https://github.com/vercel/ai-elements
- shadcn/ui 2026-10-14 发布 AI Elements、Trace、Code Block：https://ui.shadcn.com/docs/changelog （源文件 `apps/v4/content/docs/changelog/2026-10-ai-elements.mdx`）。原话："Each one is a composition of shadcn/ui components that you copy into your project. There is no package to install. The code is yours."
- shadcn/ui 2026-07-02 起新项目默认用 Base UI（"Base UI is the default component library in shadcn/ui... Radix is still fully supported"），源文件 `2026-07-base-ui-default.mdx`。

### 3.2 Vercel 老版：依赖 Radix，AI SDK 只用到类型

- 48 个部件（`packages/elements/src/*.tsx`），底子是 shadcn/ui 的 Radix 版（`radix-ui: latest`、`@radix-ui/react-use-controllable-state`）。
- 依赖一长串：`ai ^6`、`streamdown` 加 4 个插件、`shiki`、`motion`、`lucide-react`、`use-stick-to-bottom`、`nanoid`、`ansi-to-react`、`@xyflow/react`、`katex`、`media-chrome`、`@rive-app/react-webgl2` 等。
- AI SDK：所有部件对 `ai` 都是 `import type`（`UIMessage`、`ToolUIPart`、`ChatStatus` 等），搜过没有运行时引用。所以**不装 AI SDK 也能跑**，但要把这些类型换成看板自己的。README 写的前提是 Next.js + AI SDK + shadcn/ui。

### 3.3 shadcn/ui 新版：Base UI 版齐全，不依赖 AI SDK

21 个对话套路，每个都有 Base UI、Radix、React Aria 三版（`apps/v4/content/docs/ai-elements/{base,radix,aria}/`，提交 `e6e247e`，2026-12-15）：chain-of-thought、chat、checkpoint、confirmation、context、file-tree、inline-citation、message、model-selector、plan、prompt-input、queue、reasoning、sources、stack-trace、subagent、suggestion、task、terminal、test-results、tool。

它们由这些基础部件拼成（Base UI 版源码在 `apps/v4/registry/bases/base/ui/`），我看了引用：

| 部件 | 行数 | 引了什么 |
|---|---|---|
| `message.tsx` | 91 | 只有 react、`cn` |
| `bubble.tsx` | 120 | `@base-ui/react` 的 merge-props、use-render，cva |
| `trace.tsx` | 173 | 本库 collapsible（Base UI Collapsible） |
| `message-scroller.tsx` | 139 | `@shadcn/react/message-scroller`、button |
| `attachment.tsx` | 209 | Base UI merge-props、use-render，cva，button |
| `code-block.tsx` | 257 | cva，button |
| `input-group.tsx` | 149 | cva，button、input、textarea |
| `drawer.tsx` / `sheet.tsx` | 227 / 140 | Base UI Drawer / Dialog |
| `questionnaire.tsx` | 335 | `@shadcn/react/questionnaire` |

- 这些部件都不引 `ai`；只有示例文件（`apps/v4/examples/base/*-demo.tsx`）用 `@ai-sdk/react` 的 `useChat`。所以**不依赖 AI SDK**。
- 部件里有 `cn-message` 这类类名，是给各套外观（base-rhea 等）留的挂钩，定义在 `apps/v4/registry/styles/style-*.css` 里，用 `@apply` 写。手工拷要么从文档页「Manual」页签拷展开后的版本，要么自己把挂钩换成具体的类。**我推测**命令行装时会自动展开。
- 图标：源码里是占位，按选的图标库替换；看板照样子图用自己的内联 SVG 即可。
- 迁移表：老版 `conversation.tsx` → Chat，`tool.tsx` → Tool（基于 Trace），`confirmation.tsx` → Confirmation（Item + Button），`question.tsx` → Questionnaire，`shimmer.tsx` → shimmer 工具；`artifact`、`canvas`、`persona` 等 16 个没重做（见 `ai-elements/index.mdx` 的 "Migrating from AI SDK Elements"）。

### 3.4 对得上样子图的（对照 `rules-v2.md`）

| 样子图 | 用哪个 | 要自己改的 |
|---|---|---|
| 交办人的话靠右气泡，AI 回复全宽正文 | Message（`align="end"/"start"`）+ Bubble | AI 那侧不用气泡 |
| 对话滚动、新回复贴底、往上翻旧的 | Chat / Message Scroller（`@shadcn/react`） | 跟现有的乱序修复（#604）对一下 |
| 连着的操作记录合成一行「跑了 8 条命令」，点开看明细 | Trace（Tool、Chain of Thought 都基于它） | 中文文字、合并逻辑 |
| 「正在跑命令…」 | Trace 的 running 状态 / shimmer | — |
| AI 在等你：一句说明、命令原文、允许这一次 / 允许并应用 / 拒绝 | Confirmation（Item + Button） | 样子图要占输入框的位置、不放在对话里，布局要改 |
| 输入框：左加号，右边发送和停止合一 | Prompt Input（Input Group + Textarea + Button） | 停止键并进发送键自己写 |
| 「排队中」小卡 | Queue | — |
| 「⋯」菜单、对话列表抽屉、叫停确认从底部弹出 | 不属于 AI Elements：Base UI Menu、Drawer、AlertDialog（shadcn 有对应的 dropdown-menu、drawer、alert-dialog Base UI 版） | — |
| 终端画面 | 有 Terminal 套路，但看板现有的终端画面不用换 | — |

## 4. Tailwind 跟样式记号检查怎么共存

### 4.1 主题变量对 tokens.css

Tailwind v4 用 `@theme` 里的变量决定有哪些类。命名空间出处：https://tailwindcss.com/docs/theme （源文件 tailwindlabs/tailwindcss.com `src/docs/theme.mdx`）。

| tokens.css 现在的名字 | Tailwind 命名空间 | 怎么接 |
|---|---|---|
| `--color-*` | `--color-*` | 原样能用；类名变成 `bg-bg-page`、`text-text-primary`（前缀重复，要不要改名另定） |
| `--font-sans`、`--font-mono` | `--font-*` | 原样 |
| `--radius-*` | `--radius-*` | 原样 |
| `--font-size-*` | `--text-*` | 改名 |
| `--line-height-*` | `--leading-*` | 改名 |
| `--space-*` | `--spacing`（倍数基数） | 用 `--spacing: 4px`，类名写 `p-2`、`gap-3`；现有 1、2、4、6、8、12、16、24、32px 正好是 px、0.5、1、1.5、2、3、4、6、8 倍。**不要**定义 `--spacing-md` 这种带名字的：实测它会顶掉 `max-w-md`、`w-md`（变成 8px），哪怕 Tailwind 自带的 `--container-md` 还在 |
| `--size-*`、`--space-safe-top`、`--space-safe-bottom` | 没有对应 | 留成根变量（安全区照 #613 要能被测试覆盖），写成 `w-(--size-reading-col)`、`pt-(--space-safe-top)` 引用（实测能用） |
| `--color-shadow` | `--shadow-*` 要的是整条阴影 | 另写 `--shadow-*` |

实测之一（临时工程）：`@theme { --*: initial; …看板记号… }` 之后——

- 生成：`bg-bg-page`、`text-body`、`leading-body`、`p-md`、`rounded-md`、`font-sans`、`flex`（不靠主题的类照常）、`w-(--size-reading-col)`。
- 不生成：`p-4`、`bg-red-500`、`text-sm`、`shadow-md`，**也不生成** `md:flex`、`sm:block`、`font-semibold`、`ease-out`、`gap-2.5`。断点、字重、缓动、间距基数全没了，所以不能全清（盲审第 1 条，属实）。
- **照样生成**：`p-[13px]`、`text-[14px]`、`bg-[#fff]`（方括号里直接写值）。

实测之二（临时工程），只清 `--color-*`、`--text-*`、`--font-*`、`--radius-*`、`--shadow-*`：

- 断点、`font-semibold`（`--font-*: initial` 不会顺带清 `--font-weight-*`）、`ease-out`、`p-2`、`gap-2.5`、`bg-transparent`、`text-current`、`bg-inherit` 都还在。
- `bg-red-500`、`bg-white`、`text-sm`、`rounded-lg`、`shadow-lg` 没了。
- `hover:p-[13px]`、`-m-[4px]`、`bg-[red]` 照样生效，检查程序要拦。
- 主题变量只输出用到的；只在旧 CSS 里 `var(--…)` 用到的也会输出，一个都没用到的才丢（实测），所以旧 CSS 不会因此断掉。官方说法："By default only used CSS variables will be generated"，要全输出用 `@theme static`。

另外拷 shadcn 部件时会遇到它自己的颜色名（`bg-background`、`text-muted-foreground`、`border-border`、`bg-primary` 等十几个）。两种接法：拷的时候改成看板的名字；或在 tokens.css 里用 `@theme inline` 给它们起别名指向看板的记号。**我建议**拷时改名，只留一套叫法。

### 4.2 检查程序怎么改（结论，不改代码）

现状：`tools/quality/check-style-tokens.ts` 扫 `apps/board` 下的 `.css/.ts/.tsx/.html`，排除 `tokens.css`；CSS 用 postcss 的 `walkDecls` 查颜色、字号、间距和自定义属性定义；TS 查内联样式对象，另外扫**所有**字符串里的 `#hex` 和颜色函数。

1. **`@theme` 只许放在 tokens.css**：不用改。别的 CSS 文件里写 `@theme { --x: … }`，里面的声明是 `--` 开头，已经会被「禁止在取值表以外定义自定义属性」拦下。
2. **CSS 里的 `@apply` 要查**：`@apply` 是 at-rule，`walkDecls` 看不到。加一步 `walkAtRules("apply")`，把参数当类名列表，走下面第 3 条的规则。
3. **类名里的方括号值要查**（主要缺口）：
   - 现在已经能拦的：`bg-[#fff]`、`bg-[rgb(…)]`，字符串颜色扫描会抓到。
   - 拦不住的：`p-[13px]`、`gap-[3px]`、`text-[14px]`、`[padding:3px]`，还有变体和负号前缀（`hover:p-[13px]`、`-m-[4px]`）。方括号里写颜色名（`bg-[red]`）也拦不住：`style-tokens-css.ts` 第 48–52 行的字符串扫描只认 `#hex` 和颜色函数。
   - 规则跟 CSS 那边对齐，先剥掉变体前缀和负号再判断：
     - 间距类（`p*`、`m*`、`gap*`、`space-*`）和字号类（`text-[长度]`）的方括号里只放行 `var(--…)` 和 `(--…)`；
     - 颜色类方括号里的颜色名也拦；
     - `[属性:值]` 交给现有的 `checkCssDeclaration`（下划线换回空格）；
     - 间距倍数只放行 0、px、0.5、1、1.5、2、3、4、6、8。
   - 扫描范围照颜色扫描的做法：所有字符串。宽高这类现在 CSS 也不管，类名也不管（例如 shadcn 里的 `max-w-[80%]`）。
4. **写错的类静默不生效**（自带的颜色、字号清掉后 `text-sm` 什么也不出）：可选两种——
   - 加 `eslint-plugin-better-tailwindcss` 4.11.0 的 `no-unknown-classes`；它的 `no-restricted-classes` 也能用正则禁方括号值。仓库已有 ESLint 10，插件声明支持。出处：https://github.com/schoero/eslint-plugin-better-tailwindcss 。迁移期旧 CSS 的类名会被全报未知，仓库又是 `noInlineConfig: true`（`eslint.config.ts` 第 37 行），只能在 ESLint 里按 `files` 只对换完的目录开，或者用 `ignore` 写旧类名。它的 `detectComponentClasses` 能不能认出普通 CSS 里的旧类，我没实测。
   - 不加依赖：检查程序里用 Tailwind 自己的编译接口逐个类名看有没有生成。**我推测**能做，接口细节没查。
   **我建议**第 3 条写进现有检查（规矩一处管），第 4 条用 ESLint 插件、按 `files` 逐步开。
5. **合并类名要登记所有自定义名**：`cn` 和 tailwind-merge 默认只认 Tailwind 自带的名字。实测：
   - `text-body text-text-primary` 会把字号吃掉；
   - `leading-body leading-tight`、`rounded-md rounded-composer`、`p-md p-lg`、`gap-2 gap-md` 两个都留，没合并；
   - 倍数写法的 `p-2 p-3` 能正常合并成 `p-3`。

   用 tailwind-merge 的 `extendTailwindMerge`（`cn/config` 的 `createCn` 是同一套写法），把字号、行高、圆角、阴影的自定义名都登记上，再加一个测试：tokens.css 里每个名字都合并正确。出处：`cn` 的 README（npm `cn` 0.5.2）、tailwind-merge 文档。

### 4.3 迁移时注意

- 旧 CSS 没放进 `@layer`，Tailwind 的类在 `@layer utilities` 里；按 CSS 层叠规则，不分层的样式压过分层的。同一个元素上旧类和 Tailwind 类打架时旧的赢。`narrow-mobile.css` 里 `:root:root input/textarea`（手机输入框至少 16px，第 76 条）会压过新输入框上的字号类，这正是要的。
- Tailwind 的 Preflight 会重置按钮、标题、列表等默认样式。官方给了只引 theme 和 utilities、不引 Preflight 的写法（https://tailwindcss.com/docs/preflight#disabling-preflight ）。
  - 实测（临时工程）：不引 Preflight 时，`border` 类自己会写 `border-style: var(--tw-border-style)`，这个变量用 `@property` 登记了默认值 `solid`，所以边框照样是实线。
  - 但按钮的底色、内边距、字体，标题段落的外边距，列表圆点这些浏览器默认样式会留下，拷来的部件默认有 Preflight。
  - **盲审后改建议**：Preflight 一开始就开。旧 CSS 不分层，它自己写了的属性都压过 Preflight，只有靠浏览器默认样式的地方会变；开之前在 390×844、1280×800 把在用页面截图对比，变了的在旧 CSS 里补明写。影响面有多大我没量，**我推测**不大：`board-shell.css` 已有 `* { box-sizing }`、`body { margin: 0 }`。
- 看板没有 `vite.config`。所有打包都是手写 `viteBuild`：
  - 30 处打的是看板：发版 `tools/release/packaging/staging.ts`，`apps/server/src/` 下 14 个测试、15 个测试夹具；
  - `tools/guard/install-shims/shim-installer.ts` 那处打的是防泄露替身。
  
  接 Tailwind 前要先统一，不然有的地方打出来没样式。复审后在仓库副本（`3e78402` 的本地克隆，Node 26.13.1，`pnpm install --frozen-lockfile`）里实测了「看板放 `vite.config.ts`、30 处删行内 `plugins`」：
  - **配置会被读到**：`viteBuild({ root: 看板目录 })` 会自动读 `apps/board/vite.config.ts`。
  - **行内插件会合并**：30 处保留行内 `plugins: [react()]` 的话，跟配置文件合并后 React 插件出现两份（`resolveConfig` 列出的插件名里每个 React 钩子两遍），照样能打包、产物字节数一样，但要删干净。
  - **没读到配置会报错**：传 `configFile: false` 不读配置的构建，碰到 `@import "tailwindcss" source(...)` 直接报错（lightningcss 不认识 `source`），会大声失败，不会悄悄没样式。
  - **要补两处**：`vite.config.ts` 不在任何 tsconfig 里时 ESLint 报「not found by the project service」，加进根 `tsconfig.json` 的 `include` 后 ESLint、`typecheck` 都过；删掉行内插件后，`apps/server` 和根 `package.json` 里的 `@vitejs/plugin-react` 没人用了，knip 会报，删掉后过。
  - **发版那条路**：从干净提交导出后只 `pnpm install --prod` 装生产依赖（`staging.ts` 第 148、161 行）。构建插件放 `devDependencies` 时实测失败（`Cannot find package '@tailwindcss/vite'`）。把 `vite`、`@vitejs/plugin-react`、`@tailwindcss/vite`、`tailwindcss` 放进看板的 `dependencies` 后实测通过，打出的 CSS 经过了 Tailwind 处理。服务端和命令行的 `package.json` 都不依赖看板，这些不会进发版包。
  - **全部过了**：`check:layout`、`check:deps`、`typecheck`、ESLint（`vite.config.ts` 和改过的文件）、`check:unused`、`check:style-tokens`、`board-dense-rows.e2e.test.ts`、完整的 `exportCleanCommitAndStageApp`。
- 开着 Tailwind 和 Preflight（`styles.css` 开头加 `@import "tailwindcss" source("./")`），跑 `apps/server/src/` 下全部端到端测试：281 个里挂 2 个。
  - `board-shell.empty-states.e2e.test.ts`：样式快照里边框从 `0px none` 变成 `0px solid`，宽度为 0，看不出来，是 Preflight 的 `border: 0 solid` 造成的。
  - `board-composer-slash-picker.select.e2e.test.ts`：在没改过的 `3e78402` 上连跑两次也挂，跟这次无关，**我推测**跟本机无头浏览器有关，没往下查。
  - 所以开 Preflight 对现有页面的可测影响只有这一处快照。
- Tailwind 默认不扫 `.gitignore` 里的文件和 `node_modules`（https://tailwindcss.com/docs/detecting-classes-in-source-files ）。拷进仓库的部件不受影响。

## 5. 体积

公开数字：Tailwind 官网首页写 "most Tailwind projects ship less than 10kB of CSS to the client"（tailwindlabs/tailwindcss.com `src/components/home/explainer-section.tsx`）。Base UI 按部件的公开体积数字**没查到**，下面是我实测的。

实测方法：React 19.3.1 + Vite 8.3.8 生产打包，`gzip -9` 后的字节数（KB 按 1000 字节）。源码在临时工程里，没放进仓库。

| 打包内容 | JS gzip | 比最小 React 多 |
|---|---|---|
| 最小 React 应用 | 67.8 KB | —（跟 ADR 0011 写的 68 KB 对得上） |
| + Base UI 7 个部件（Drawer、Menu、Collapsible、AlertDialog、Dialog、Popover、Tooltip） | 124.8 KB | **+57.0 KB** |
| 只加 Collapsible / Popover / Tooltip / Dialog / Drawer / Menu | — | +3.0 / +9.4 / +10.1 / +10.5 / +11.4 / +15.8 KB（共用内部代码，不能直接相加） |
| + Radix 6 个 + vaul 抽屉（同一组） | 109.2 KB | +41.4 KB |
| + React Aria Components 5 个（没有滑动抽屉，用 Modal 代替） | 119.4 KB | +51.6 KB |
| + Ark UI 6 个（含 Drawer） | 128.4 KB | +60.6 KB |

| CSS | gzip |
|---|---|
| Tailwind 只有 Preflight 和主题（一个类都不用） | 1.4 KB |
| Tailwind + 71 个常见类（抽屉、菜单、按钮、等宽块） | 3.8 KB |
| 看板现有 CSS 源文件合计（127 KB，未压缩、带注释） | 17 KB |

Tailwind 本身不往 JS 里加东西（实测加类前后 JS 只差类名字符串，约 0.6 KB）。现有看板整包（复审时在仓库副本 `3e78402` 上补量）：JS 1189 KB、gzip 335.6 KB；CSS 106.6 KB、gzip 15.0 KB；service worker 另有 gzip 54.7 KB。Base UI 那 57 KB 约是现有看板 JS 的 17%。接上 Tailwind 后 JS 字节数不变（实测同为 1189051 字节）。

## 6. 对照：Radix、React Aria、Ark UI 跟 Base UI

数据：npm 近 12 个月稳定版次数（2025-12-16 起）；GitHub 近半年提交数（2026-06-16 起，默认分支）；星数和最近推送都是 2026-12-16 查的。

| | Base UI | Radix | React Aria Components | Ark UI |
|---|---|---|---|---|
| 谁做 | MUI；关于页写 "From the creators of Radix, Material UI, and Floating UI" | WorkOS（README 版权行） | Adobe | Chakra UI 团队 |
| 许可证 | MIT | MIT | Apache-2.0 | MIT |
| 近 12 个月稳定版 | 10 | 15 | 13 | 23 |
| 近半年提交 | 857 | 229 | 402 | 217 |
| 星 | 1.2 万 | 2.0 万 | 1.6 万（整个 react-spectrum） | 0.6 万 |
| 无障碍 | 照 WAI-ARIA 写法，官方说在多种平台、读屏软件上测过 | 照 WAI-ARIA | 最讲究：README 写鼠标、触屏、键盘、读屏都专门调过，30 多种语言 | 照 WAI-ARIA，README 写用真实辅助工具测过 |
| 手机触屏 | Drawer 自带滑动关闭、停靠点（1.2.0 新加，1.3.0 转正） | 没有抽屉；常配的 vaul 作者在 README 写了停更，最后一版 2024-12-14 | README 写 "optimized for mouse, touch, keyboard, and screen reader interactions"；**没查到**带滑动关闭的抽屉 | 有 Drawer |
| 体积（同组部件，第 5 节） | +57 KB | +41 KB（含 vaul） | +52 KB | +61 KB |
| shadcn/ui 有没有对应版本 | 有，2026-07 起默认 | 有 | 有（2026-07 加入） | 没有 |

一两句话的结论（给「考虑过的做法」）：

- **Radix**：最小、最老牌，shadcn 照样支持；但没有抽屉，配的 vaul 已停更，提交量只有 Base UI 的四分之一，shadcn 自己已经把默认换走。
- **React Aria**：无障碍和触屏做得最细，有大公司长期养；但没有带滑动关闭的抽屉，部件自带的结构多、改外观要顺着它的写法，体积跟 Base UI 差不多。
- **Ark UI**：状态机驱动、一套代码多框架，发版最勤；但最重，shadcn 没有它的版本，对话部件要全自己写。
- AI 写哪家更熟：**没查到**公开评测数据。

## 出处汇总（查询日期都是 2026-12-16）

- npm 注册表：`https://registry.npmjs.org/{tailwindcss,@tailwindcss%2fvite,@base-ui%2freact,@base-ui-components%2freact,@shadcn%2freact,cn,shadcn,ai-elements,radix-ui,react-aria-components,@ark-ui%2freact,vaul,eslint-plugin-better-tailwindcss}`
- Base UI：https://github.com/mui/base-ui （CHANGELOG.md；docs 源文件 `docs/src/app/(docs)/react/overview/{about,accessibility}/page.mdx`、`components/drawer/page.mdx`）；网站 https://base-ui.com
- Vercel AI Elements：https://github.com/vercel/ai-elements （README、LICENSE、`packages/elements/package.json`、`packages/shadcn-ui/package.json`，提交 `6a8870c`）
- shadcn/ui：https://github.com/shadcn-ui/ui （提交 `e6e247e`）；https://ui.shadcn.com/docs/ai-elements ；https://ui.shadcn.com/docs/changelog
- Tailwind 文档：https://tailwindcss.com/docs/theme 、/docs/preflight 、/docs/detecting-classes-in-source-files （源文件在 tailwindlabs/tailwindcss.com）
- FSF 许可证兼容表：https://www.gnu.org/licenses/license-list.html
- vaul：https://github.com/emilkowalski/vaul ；React Aria：https://github.com/adobe/react-spectrum ；Ark UI：https://github.com/chakra-ui/ark ；Radix：https://github.com/radix-ui/primitives

## 盲审意见的处理

第一轮盲审结论 ADR-CHANGE，提了 10 条；第三轮结论 ADR-OK。每条都在仓库 `140a5c3` 上自己看过文件和行，或实测过。

1. **`--*: initial` 误杀全套主题、`--spacing-md` 污染 `max-w-md`**：属实（实测断点、字重、缓动、`gap-2.5` 全没了；`max-w-md` 取到 `--spacing-md`，自带容器宽度还在也一样）。**改了**：只清颜色、字号、字体、行高、圆角、阴影六个命名空间，间距用 `--spacing: 4px` 倍数、不定义带名字的间距。
2. **31 处手写 `viteBuild`**：基本属实，数字要更正。31 个文件里 30 处打的是看板（发版 1 处，`apps/server/src/` 下 14 个测试、15 个夹具）；`tools/guard/install-shims/shim-installer.ts` 打的是防泄露替身，不受影响。「62 处」是把 import 也算进去了。**改了**：「先抽统一的看板构建入口」写成动手第一步。
3. **改 tokens.css 会打爆 4 份样式单测**：属实（`shared.tokens.test.ts` 第 34 行、`shared.token-values-kept.test.ts` 第 104–113 行只读 `atRules.length === 0` 的声明，95 个旧名写死；`shared.style-values.test.ts`、`shared.narrow-mobile.test.ts` 写死旧名）。另外多查出两个端到端测试、样式检查自己的 3 个测试和 CSS 读取夹具也绑着旧名。**改了**：ADR 列全这些，要求跟 tokens.css 同单改；「正文不大于 13px」照第 78 条本来就要改。
4. **「换成中文」违反第 30、36 条**：属实（第 30 条界面文字中英两份；第 36 条只在两份词典里；`eslint.config.ts` 第 122、129 行开了 `orca/no-chinese-in-source`、`orca/no-hardcoded-jsx-text`，后者连 `aria-label`、`title`、`placeholder`、`alt` 也查）。**改了**：文字走 `packages/i18n` 两份词典，经 `@orca-board/i18n` 取。
5. **拷 shadcn 部件和放声明文件撞目录规矩和严 ESLint**：属实（`vocabulary.ts` 第 95–104 行禁 `components`、`lib`、`utils` 等目录；`shared/` 非测试文件正好 12 个满额；根目录白名单没有声明文件；`noInlineConfig: true`、禁 `as`、严布尔、函数 60 行、文件 300 行都在 `eslint.config.ts`）。实看 shadcn 的 Base UI 文件：真正的 `as` 断言只有 1 处，但写死的英文 `aria-label`（Copy、Loading、Scroll to end）和每个文件 6–15 个导出（knip 会报没人用的）都要改。**改了**：基础交互件拷来大改，放 `shared/overlays/`、`shared/controls/`；对话部件照结构重写，放 `conversation/messages/`、`conversation/activity/`、`conversation/composer/`、`questions/`；声明文件放 `docs/reference/third-party-notices.md`，发版包带上。
6. **关 Preflight 会让按钮边框错乱、`no-unknown-classes` 会报旧类**：部分属实。Tailwind v4 不引 Preflight 时 `border` 照样是实线（实测：`--tw-border-style` 用 `@property` 登记了默认值 `solid`），这半句不对；按钮底色、内边距、标题外边距这些浏览器默认样式确实会留下。未知类那半句属实，仓库又禁注释关检查。**改了**：Preflight 一开始就开，开前截图对比在用页面；`no-unknown-classes` 在 ESLint 里按 `files` 只对换完的目录开。
7. **依赖清单、`cn` 登记范围、检查缺口**：属实（实测 `leading-*`、`rounded-*`、带名字的 `p-*` 都合并不了；`bg-[red]`、`hover:p-[13px]`、`-m-[4px]` 都能生成，现有检查拦不住）。**改了**：依赖清单写明装 `tailwind-merge`、`clsx`，不装 `cn`、`class-variance-authority`、`@shadcn/react`；登记字号、行高、圆角、阴影全部自定义名并加测试；检查规则补颜色名方括号、变体和负号前缀、间距倍数白名单。
8. **漏比替代路线和 iOS 主屏幕真机风险**：属实。**改了**：「考虑过的做法」补了 CSS Modules、三种 Tailwind 主题处理、只用 Base UI 原语加自写对话部件。「后果」补了 iOS 独立窗口 `100dvh`、安全区、软键盘、滚动穿透、边缘手势，验收照 #613 的做法写。查到的依据有两条：Base UI 源码注释承认 iOS 地址栏收起时锁不住滚动；Drawer 有 `VirtualKeyboardProvider`（1.6.0 起）。
9. **边界没写清**：属实。**改了**：安全区留根变量、用 `pt-(--space-safe-top)` 引用；不装 `cn`，合并配置放 `shared/styling/`；对话滚动沿用现有写法、不装 `@shadcn/react`；图标用内联 SVG；来源文件头统一用英文。
10. **`class-variance-authority` 是 Apache-2.0**：属实（npm 0.7.1 `license: Apache-2.0`）。**改了**：报告第 1、2 节和 ADR 都写明；ADR 定为不装，真装时声明文件加 Apache 全文。

## 复审意见的处理

复审结论 ADR-CHANGE，提了 3 条。3 条都在仓库 `3e78402` 上看过文件和行，构建入口和 Preflight 另在本地克隆里实测（见第 4.3 节）。ADR 按对接的方向改了写法：只定选什么、为什么、必须守住的约束和已知的坑；目录落点、构建入口、迁移分步写进新的一节「实施单要解决的事」，列出查到的规矩（文件和行），由实施单定，CI 兜底。

1. **`shared/` 开子目录撞 `check:layout`**：属实。`apps/board` 已打开目录检查（`opened-blocks.ts` 第 6 行）；一层有子文件夹后只准放登记过的入口（`structure-rules.ts` 第 243–270 行），而 `vocabulary.ts` 第 124–164 行的登记表里没有 `apps/board/src/shared`；`shared/` 里的文件要被至少两个功能引用（`source-rules.ts` 第 235–273 行）。**改了**：删掉 `shared/overlays`、`controls`、`styling` 这些具体落点，改成约束（只一个功能用的放那个功能目录，真跨功能了再进 `shared/` 并一并解决平铺文件的归类或登记），规矩连同文件和行列在「实施单要解决的事 › 部件放哪」。
2. **抽构建函数撞 `check:deps`**：属实。`.dependency-cruiser.mjs` 禁跨应用互引（第 57 行起）、apps 引 tools（第 69 行起）、tools 引 apps（第 93 行起）。**改了**：实测「看板放 `vite.config.ts`、30 处删行内 `plugins`」可行，写成推荐做法。同时写明实测出的三个附带条件：要加进根 `tsconfig.json`；构建插件要放看板的 `dependencies`，否则发版从干净提交只装生产依赖时会失败（复审没提到，这次实测查出）；删掉没人用的 `@vitejs/plugin-react`。行内插件和配置文件会合并、React 插件装两份，也一并写明。
3. **改名打断旧 CSS 引用**：属实，数字是行数。`apps/board/src` 下 19 个旧 CSS 文件、618 行（按出现次数是 778 处）在用 `var(--space-*)`、`var(--font-size-*)`、`var(--line-height-*)`。另外查出 `conversation/session/popover-clamp.ts` 第 8 行在运行时读 `--space-md`。**改了**：约束 6 写明旧名和旧值一直留在 tokens.css 的 `:root`，直到最后一页旧 CSS 删掉；新名另加。顺带写明：旧名留着时那几个只读顶层声明的 tokens 测试照样能过，删旧名那步再改；颜色新旧同名、只能定义一处，交给实施单定。

附带发现两件，跟复审无关：
- 开着 Tailwind 和 Preflight 跑看板相关端到端测试 281 个，因此多挂的只有 1 个空状态样式快照（边框样式名变了，宽度为 0）。
- `board-composer-slash-picker.select.e2e.test.ts` 在没改过的 `3e78402` 上本机也挂。
