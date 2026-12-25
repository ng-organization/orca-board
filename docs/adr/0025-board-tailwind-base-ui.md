# 看板样式用 Tailwind，交互组件用 Base UI

看板界面重做（第 77–82 条）起，样式改用 Tailwind CSS，菜单、抽屉、弹窗这类交互组件用 Base UI，对话部件参考 shadcn/ui 的 AI Elements（Base UI 版）。交办人 2026-12-15 定（decisions 第 80 条，同意推荐）。换的是看板的界面框架，照第 13 条写本篇。

本篇只定选什么、为什么、必须守住的约束和已知的坑。放哪个目录、构建入口怎么抽、迁移怎么分步，由实施单定，CI 的检查兜底。查到的规矩列在「实施单要解决的事」。事实见调研[「界面重做换组件库的事实核对」](../research/ui-stack-facts.md)（查询日期 2026-12-16）。

## 定了什么

- **样式**：Tailwind CSS v4，用 `@tailwindcss/vite` 接进 Vite。
- **交互组件**：Base UI（`@base-ui/react`），用到哪个部件引哪个子路径。样子图要的抽屉、底部确认、「⋯」菜单、折叠先用 Drawer、AlertDialog、Menu、Collapsible。
- **对话部件**参考 shadcn/ui 的 AI Elements（Base UI 版），分两种：
  - **基础交互件拷来大改**：抽屉、菜单、确认、折叠的薄包装，按钮，输入框组。保留结构，按仓库规矩改：
    - 换成看板记号；
    - 文字进词典；
    - 删掉没用的导出，改掉引用路径。
  - **对话部件照结构重写**：消息和气泡、操作记录折叠、批准、输入框、排队。参考它的部件拆法和类名思路，在看板里重写，不整文件拷。它按 AI SDK 的数据写，看板的数据来自 herdr-core。
- **合并类名**用 `tailwind-merge` 加 `clsx`。不装 shadcn 的 `cn`、`class-variance-authority`、`@shadcn/react`。
- **图标**用内联 SVG，不装图标库。
- 不依赖 AI SDK。Vercel 原来那套 AI Elements 已宣布停更，不参考。

### 必须守住的约束

1. **记号只有一份**，在 tokens.css。Tailwind 的主题只清看板要管的命名空间：颜色、字号、字体、行高、圆角、阴影。断点、字重、缓动这些照用自带的，不许 `--*: initial` 全清。
2. **间距用 Tailwind 的 4px 倍数，只放行看板现有那几档**（对应现在的 1、2、4、6、8、12、16、24、32px）。不定义带名字的间距（如 `--spacing-md`）。
3. **方括号里直接写值**（`p-[13px]`、`bg-[red]`，含 `hover:`、负号前缀）由样式检查拦下，跟现在 CSS 里不准写死颜色、字号、间距同一条规矩。
4. **界面文字**照第 30、36 条只放 `packages/i18n` 两份词典，含 `aria-label`、`title`、`placeholder`、`alt`。
5. **看板的构建配置只有一份**。所有打看板的地方（发版、测试、测试夹具）用同一套插件，不许有的地方带 Tailwind、有的不带。
6. **迁移期旧记号名不断**：tokens.css 里旧的 `--space-*`、`--font-size-*`、`--line-height-*` 等名字和值一直留在 `:root`，直到最后一页旧 CSS 删掉才去掉。新名字另加，不改旧名。
7. **Preflight 一开始就开**，开之前把在用页面截图对比，变了的在旧 CSS 里补明写。
8. **拷了代码的文件**：文件头用英文写来源和 "modified"。第三方声明文件随发版包带上，含打进看板包的依赖的许可证。
9. **手机主屏幕的坑照 #613 的做法守住**，每换一页都在手机视口按 #613 的验收法跑，每换完一批在 iPhone 主屏幕真机看一次（见「后果」）。
10. **版本照 pnpm 的 14 天规定手动挑**。

## 为什么

按第 80 条的方向（照大厂做法，不自己从零写交互），再比维护、手机、体积、能不能拿现成部件参考。

- **Tailwind**：
  - 打包只出用到的类。实测只有 Preflight 和主题时 CSS 是 1.4 KB（gzip），加 71 个常见类是 3.8 KB，JS 不变。
  - 主题变量能直接接看板现有的记号。只清颜色、字号这几个命名空间，乱写的值要么不生效、要么被检查拦下。
  - 能参考的对话部件都用 Tailwind 写。
- **Base UI**：
  - 2025-12-11 发 1.0，之后一年发了 10 个稳定版，近半年 857 次提交，是几家里最活跃的。
  - 关于页写 "From the creators of Radix, Material UI, and Floating UI"；shadcn/ui 2026-07 起把它当默认。
  - 按 WAI-ARIA 做了键盘、焦点、读屏。
  - 手机上要的抽屉自带滑动关闭和软键盘处理（`Drawer.VirtualKeyboardProvider`）。
- **基础件拷、对话件重写**：
  - shadcn/ui 的 AI Elements 是「拷代码、没有包」，跟第 80 条一致，Base UI 版齐全、不引 AI SDK。
  - 仓库的 ESLint（不准写 `as`、禁注释关检查，以及当时的函数与文件行数上限；行数上限后来已去掉，见 decisions 第 179 条）、词典、knip 和目录规矩都跟它不同，对话件整文件拷来也要改掉大半。
  - 基础交互件结构简单，改起来少。
- **体积**：Base UI 用 7 个常用部件 JS 实测多约 57 KB（gzip）。看板是能加到手机主屏幕的网页应用，只在第一次打开时下载（同 ADR 0011）。
- **不装 `cn`、`class-variance-authority`、`@shadcn/react`**：前两个是 0.x，`class-variance-authority` 还是 Apache-2.0、一年多没发版。它们干的事用 `tailwind-merge` 和普通对象表就够。
- **约束 2、5、6 都是实测或查仓库得来的**：
  - 带名字的间距会顶掉 `max-w-md`。
  - 没读到 Tailwind 插件的构建会直接失败。
  - 旧 CSS 有 19 个文件、618 行在用旧名字，`popover-clamp.ts` 还在运行时读 `--space-md`。

## 考虑过的做法

- **Radix**：
  - 好处：最小（同一组部件多 41 KB），shadcn/ui 照样支持。
  - 不选：没有抽屉，常配的 vaul 作者已写停更；近半年提交只有 Base UI 的约四分之一；shadcn/ui 已把默认换成 Base UI。
- **React Aria Components**（Adobe）：
  - 好处：无障碍和触屏做得最细。
  - 不选：没查到带滑动关闭的抽屉；结构多、改外观要顺着它；体积跟 Base UI 差不多；Apache-2.0。
- **Ark UI**：
  - 好处：状态机驱动、多框架。
  - 不选：最重（同组多 61 KB），shadcn/ui 没有它的版本。
- **样式用 CSS Modules**：
  - 好处：现有手写 CSS 和检查几乎不动。
  - 不选：能参考的部件都是 Tailwind 写的，要逐条翻；第 80 条已定 Tailwind。
- **继续手写 CSS、交互自己写**：
  - 好处：不加依赖。
  - 不选：菜单、抽屉、焦点、读屏要自己写，AI 容易写漏。
- **Tailwind 主题全保留 / 全清 / 只清颜色**：
  - 全保留：自带的颜色、字号、间距会绕开记号。
  - 全清：断点、字重、缓动全没了（实测）。
  - 只清颜色：字号、圆角、阴影还会绕开记号。
- **对话部件整套拷，或者完全自写不参考**：
  - 整套拷：照仓库规矩几乎每个文件都要大改，数据形状也不同。
  - 完全自写：要自己从头想部件怎么拆，照现成结构重写多不了多少工作量。
- **照搬 Vercel 原来的 AI Elements**：
  - 不选：已宣布停更、基于 Radix、依赖一长串。
- **用 shadcn 命令行装部件**：
  - 不选：会改配置、按它的默认值装依赖，拷来的照样要逐个改。
- **AI 写哪家更熟**：没查到公开评测数据，没拿来比。

第三者审查：另起一个 AI 盲审两轮。
- 第一轮结论要改，提了 10 条，本篇已照改。
- 复审过了其中 4 条，又指出 3 个落点会直接撞检查（`shared/` 开子目录、构建函数跨 apps/tools、改名打断旧 CSS）。本篇改为只定约束、落点交给实施单。

第三轮复核这 3 条都已改好（ADR-OK）。逐条的处理记在调研的「盲审意见的处理」「复审意见的处理」两节。

## 实施单要解决的事

下面是查到的规矩和实测结果（仓库 `3e78402`），实施单据此定做法，CI 兜底。

### 部件放哪

- `apps/board` 已打开目录检查（`tools/layout/opened-blocks.ts` 第 6 行）。
- **第一层目录**只能是功能词表里的名字或 `shared`、`testing`（`tools/layout/structure-rules.ts` 第 126–131 行；词表在 `tools/layout/vocabulary.ts`）。
- **不准建技术分类目录**：`components`、`lib`、`utils`、`hooks` 等（`vocabulary.ts` 第 95–104 行）。
- **一层有了子文件夹，该层只准放登记过的入口文件**（`structure-rules.ts` 第 243–270 行；登记表 `vocabulary.ts` 第 124–164 行，没有 `apps/board/src/shared`）。所以在 `shared/` 下开子目录，现在平铺的 19 个文件都会报错，其中 tokens.css 的路径还写死在 `tools/quality/style-tokens-css.ts` 第 11 行。
- **`shared/` 里的文件要被至少两个不同功能文件夹引用**，测试不算（`tools/layout/source-rules.ts` 第 235–273 行）。
- **当时每层直接放的文件和子文件夹有个数上限**（写本篇时 `shared/` 的非测试文件数正好到顶；该个数上限后来已去掉，见 decisions 第 182 条）。
- **由此得出的约束**：只一个功能用的部件放那个功能的目录；真被两个以上功能用了再进 `shared/`，那时一并解决 `shared/` 平铺文件的归类或入口登记。

### 构建入口

- 看板现在没有 `vite.config`。30 处各自手写 `viteBuild({ root: 看板目录, plugins: [react()] })`：发版 `tools/release/packaging/staging.ts`，加上 `apps/server/src/` 下 14 个测试、15 个夹具。
- **抽成共用函数放不下**：`.dependency-cruiser.mjs` 禁止跨应用互引（第 57 行起）、apps 引 tools（第 69 行起）、tools 引 apps（第 93 行起）；放进 `packages/host-runtime` 会把 `vite` 带进生产依赖。
- **推荐做法**（在仓库副本里实测过，下面列出的检查全过，见调研）：
  - 在 `apps/board/vite.config.ts` 写插件，30 处删掉行内 `plugins`，让 Vite 按 `root` 自己读配置。
  - 行内 `plugins` 跟配置文件会合并：不删的话 React 插件装两份。实测照样能打包，但要删干净。
  - `vite.config.ts` 要加进根 `tsconfig.json` 的 `include`，否则 ESLint 报找不到项目。
  - **发版那条路要额外处理**：发版是从干净提交导出后 `pnpm install --prod` 只装生产依赖再打包（`staging.ts` 第 148、161 行）。所以 `vite`、`@vitejs/plugin-react`、`@tailwindcss/vite`、`tailwindcss` 要放进看板的 `dependencies`。实测放进 `devDependencies` 时发版打包直接失败；放进 `dependencies` 后能过，而且服务端、命令行不依赖看板，不会带进发版包。
  - 改完后 `@vitejs/plugin-react` 在 `apps/server` 和根 `package.json` 里没人用了，knip 会报，要删。
  - 防泄露替身安装那处 `viteBuild`（`tools/guard/install-shims/shim-installer.ts`）打的不是看板，不动。
  - 实测过的检查：`check:layout`、`check:deps`、`typecheck`、ESLint、`check:unused`、一个打看板的端到端测试、完整的「干净提交导出打包」。

### 迁移

- **旧名有人在用**：旧 CSS 有 19 个文件、618 行（778 处）在用 `var(--space-*)`、`var(--font-size-*)`、`var(--line-height-*)`；`apps/board/src/conversation/session/popover-clamp.ts` 第 8 行在运行时读 `--space-md`。所以照约束 6 留旧名。
- **颜色新旧同名**（`--color-*`），只能定义一处。放 `@theme` 还是 `:root`、怎么不重复，由实施单定；jscpd 会查成段重复。
- **测试只读顶层声明**：tokens 相关测试只读不在任何 `@` 块里的声明（`apps/board/src/shared/shared.tokens.test.ts` 第 34 行、`shared.token-values-kept.test.ts` 第 104–113 行）。旧名留在 `:root` 时它们照样能过，删旧名那一步再改。同样绑着旧名的还有：
  - `shared.style-values.test.ts`、`shared.narrow-mobile.test.ts`；
  - 读 CSS 的夹具 `testing/style-checks/css-declarations-test-fixture.ts`；
  - 端到端测试 `board-dense-rows.e2e.test.ts`、`board-mobile-pwa-viewport.e2e.test.ts`；
  - `tools/quality/` 下样式检查的 3 个测试。
  - 「正文不大于 13px」那条照第 78 条本来就要改。
- **新部件拷来时**还要过 knip（没人用的导出）、jscpd（成段重复）。
- **Preflight 的影响**：实测在仓库副本里开着 Tailwind 和 Preflight，跑 `apps/server/src/` 下全部端到端测试 281 个，因此多挂的只有 1 个：`board-shell.empty-states.e2e.test.ts` 的样式快照，边框从 `0px none` 变成 `0px solid`，宽度是 0，看不出来，改快照即可。另一个挂的 `board-composer-slash-picker.select.e2e.test.ts`，在没改过的 `3e78402` 上也挂，跟这次无关。

### 检查

- **`check:style-tokens`**：
  - 补查 CSS 里的 `@apply`（at-rule，现在的 `walkDecls` 看不到）。
  - 补查类名里的方括号值，连变体和负号前缀；颜色类方括号里的颜色名也拦——`style-tokens-css.ts` 第 48–52 行只认 `#hex` 和颜色函数。
  - 间距倍数只放行看板那几档。
- **写错、不存在的类**：`eslint-plugin-better-tailwindcss` 的 `no-unknown-classes` 能查。仓库禁注释关检查（`eslint.config.ts` 第 37 行 `noInlineConfig: true`），迁移期只能在 ESLint 里按 `files` 对换完的目录开。
- **合并类名**：`tailwind-merge` 要登记看板自定义的字号、行高、圆角、阴影名，加测试钉住。
- **声明文件放哪**：根目录白名单没有声明文件（`tools/layout/layout-rules.ts` 第 10–28 行），`docs/` 下没有白名单。发版包现在只带 `LICENSE` 和 `NODE_LICENSE`（`tools/release/packaging/bundle.ts` 第 124–125 行）。

## 后果

- **动手前要先有统一的构建配置**（约束 5），改 30 处，测试和发版都受影响。
- **迁移期新旧并存**：
  - 旧名和新名同时在 tokens.css；
  - 旧 CSS 不在 `@layer` 里，会压过 Tailwind 的类，同一个元素上打架时旧的赢；
  - 哪页换完哪页删旧 CSS，最后一页删完再删旧名和改绑定旧名的测试。
- **拷来大改的基础件**，shadcn/ui 后面更新不会自动跟进；文件头和声明文件要跟着维护，能做成检查。
- **Base UI 小版本里也有标 Breaking change 的条目**（多是预览部件转正、改名），升级先看更新记录。
- **看板 JS 首次下载多约 57 KB（gzip）**。
- **打包会去掉依赖的许可证注释**（实测），看板包里现在连 React 的声明都没有。这是已有的缺口，借约束 8 一起补。
- **iPhone 主屏幕打开的坑，任何组件库都兜不住**，照 #613、#707、#1842 留下的做法：
  - **高度**：独立窗口下不透明状态栏（`black`，#707）时 `100vh` 多算一个状态栏，透明状态栏（`black-translucent`，#613）时初始包含块 `100%` 与 `100dvh` 又都少算一个状态栏（WebKit Bug 254868）；因此独立窗口里根元素（`:root:root`）取 `min(100vh, calc(100% + var(--space-safe-top)))`，`body`、`#orca-board-root` 与锁视口的外壳跟 `100%` 走，弹层走 `fixed inset-0`，不直接拿裸 `100vh` 或裸 `100dvh` 定高。
  - **安全区**：顶、底各只让一次，靠 `--space-safe-top`、`--space-safe-bottom` 两个根变量（测试能覆盖）。
  - **软键盘**：跟 `visualViewport` 调高度，不用 `transform`，不然 `position: fixed` 的抽屉和菜单会错位；双指放大时退让；收起后复位滚动。抽屉里有输入框用 `Drawer.VirtualKeyboardProvider`。
  - **滚动穿透**：Base UI 在 iOS 上锁滚动只设 `overflow: hidden`，它源码注释承认地址栏收起时锁不住。锁视口的页面由看板自己锁 `html, body`（Base UI 看到页面已锁会让开），弹层里能滚的区域加 `overscroll-behavior: contain`。
  - **边缘手势**：抽屉的滑动关闭可能跟 iOS 边缘右滑返回冲突，左侧对话列表抽屉要实测，不需要滑动的地方加 `data-base-ui-swipe-ignore`。
- **真机验证**：每换一页，都在 390×844 手机视口照 #613 的验收法跑（注入 `--space-safe-top: 59px`、`--space-safe-bottom: 34px`，模拟键盘把 `visualViewport.height` 从 844 缩到 520 再恢复）。每换完一批页面、升级在用看板以后，交办人在 iPhone 主屏幕打开看一次，不逐页审批：
  - 抽屉、菜单、底部确认打开关闭；
  - 键盘弹起收起；
  - 弹层里滚动不带动底下页面；
  - 边缘右滑不误关抽屉。
- **14 天规定下要手动挑版本**，每次加依赖都要多看一眼（同 ADR 0011）。
