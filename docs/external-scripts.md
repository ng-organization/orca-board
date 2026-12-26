# 不让只在一台机器上的脚本长回来

写给开发这个仓库的人。编排的功能要放进产品，不放在某台机器自己的脚本里（照决定第 107、132 条，`#783`）。守着它的有两样：一道检查管仓库里的文字，一条命令盘点本机的脚本。

## 检查：`pnpm run check:external-scripts`

在 `pnpm run check` 里跑，查 git 跟踪的这几类文件：

- 按整行文本扫：`.toml`、`.md`（含根目录 `AGENTS.md`、`CLAUDE.md`、`docs/`）、`.github/workflows/`、`.sh`、`.githooks/`（以及 `packages/charters/` 下非源码文件）。
- 按源码字符串扫：非测试的 `.ts`、`.tsx`、`.mts`、`.cts`、`.js`、`.jsx`、`.mjs`、`.cjs`（不含 `*.test.*` 以及非 `packages/charters/`、非 `docs/` 的测试辅助文件；只看字符串字面量、模板字符串和 `join`/`resolve` 路径分参拼接，不看注释、正则和 import/export）。字符串和模板字符串里的转义序列（`\n`、`\r`、`\t`、`\b`、`\f`、`\v`、`\0`、`\xHH`、`\uHHHH`、`\u{...}`、旧式八进制及行续行符等）会先按 TS/JS 解析后的字符串值解码再扫描，行号和列号仍按源码原文报。
- `packages/charters/` 下的非测试源码与夹具两者叠加：保留原来的按行文本扫（含注释里的路径），同时加上源码字符串里的 `python3`（及转义、路径分参拼接）检查。

**会拦下的**，报出文件、行、列：

- 家目录或缓存目录下的脚本：以 `~/`、`$HOME/`、`$XDG_CACHE_HOME/` 这类写法或 `.cache/` 开头，以 `.sh`、`.py`、`.ts`、`.js` 等脚本扩展名结尾的路径。双引号在变量后面就收的写法（`"$HOME"/` 开头）也算。
- 家目录的绝对路径：`/home/` 或 `/Users/` 后面跟着账号名，再往下还有一级的，不看扩展名（仅 `orca-board-shims/` 和 `orca` 本身放行；`git`、`gh`、`orca-claude-statusline` 写成真实账号绝对路径时照拦）。
- `~/.local/bin/` 下除放行名单（`orca`、`git`、`gh`、`orca-claude-statusline`）以外的程序位置（含 `$HOME`、`${HOME}`、`/home/<账号>`、`/Users/<账号>` 写法）；源码里用变量拼接的 `.local/bin/<程序>`（例如 `` `${homeDir}/.local/bin/x` ``、`homeDir + "/.local/bin/x"`、`join(homeDir, ".local", "bin", "x")`、`` `.local/bin/${BIN}` ``）也拦。
- 各平台和包管理器的默认目录（Homebrew、Cellar、`/usr/local` 下的 bin、Linuxbrew、Nix store、Nix 默认档案、NixOS 系统目录、NixOS 账号目录、Snap bin、macOS 应用目录；完整前缀表见 `tools/quality/external-scripts/hardcoded-location-rules.ts` 的 `DEFAULT_PLATFORM_DIR_PREFIXES`）：只允许写在 `packages/host-runtime/src/paths/` 里，别处写了就拦。
- 非注释处的 `python3` 单词：`.sh`、`.githooks/`、`.toml`（剥掉 `#` 注释后；第一行 `#!` 不当注释剥）以及源码和章程里的字符串字面量、模板字符串（第一行 `#!` 同样不当注释剥；反向拦截，不再枚举哪些语法算调用；只放过 `new Set([...])` 里元素值恰好是 `"python3"` 的纯数据查表项，以及 `python3_not_found`、`python3-venv` 等带字母/数字/下划线/连字符的复合词；`"python3 x.py"` 这类整条命令照拦）。

**不拦的**：只讲目录或配置文件的路径，例如 `~/.config/orca-board/config.toml`；POSIX 基础系统目录（`/usr/bin`、`/bin`、`/usr/sbin`、`/sbin`）；`packages/host-runtime/src/paths/` 里的默认目录表与 `python3`（确需探测 `python3` 时把程序名和探测放这里，别处从路径模块引用）；`packages/i18n/` 里的 `python3`（缺程序提示写进词典，该目录里的默认目录、`.local/bin/`、个人主目录仍照拦）；规则定义文件本身（`tools/quality/external-scripts/hardcoded-location-rules.ts` 的默认目录表、`.local/bin/` 提示与 `python3` 规则说明、`source-literal-scanner.ts` 的 `python3` 规则、`external-script-paths.ts` 的放行名单）；产品自己装的防泄露替身目录 `orca-board-shims/`；`~/.local/bin/` 下由产品安装的精确命令名（定义在 `packages/host-runtime/src/paths/install-locations.ts`：`orca` 任意写法放行，`git`、`gh`、`orca-claude-statusline` 仅放行 `~/`、`$HOME/`、`${HOME}/` 等非真实账号绝对路径写法）；`docs/adr/` 历史叙述里的默认目录和 `~/.local/bin`（真实个人主目录仍照拦，包括放行名单里的 `git`、`gh`、`orca-claude-statusline`）；非 `docs/` 的 `*.test.*` 以及非 `packages/charters/`、非 `docs/` 的测试辅助文件（`*-fixture.ts`、`.integration-helper.ts`、`.e2e-helper.ts`、`.acceptance-helper.ts`、`-test-helper.ts`；普通业务代码如 `askpass-helper.ts` 照拦）；源码注释里的说明文字（`packages/charters/` 源码除外，仍按行扫注释里的路径）。放行名单写在 `tools/quality/external-scripts/external-script-paths.ts` 和 `tools/quality/external-scripts/hardcoded-location-rules.ts`。

**这次不拦 / 查不到的**：测试文件和上述测试辅助文件里的真实个人主目录（CI 上分不出真假账号名，目前依赖本机提交钩子的私人词拦截）；`.md` 文档和 `.github/workflows/` 工作流里直接写 `python3`（这次不拦）；家目录下没有扩展名的可执行文件，写成 `~/` 开头时跟普通目录分不开（`~/.local/bin/<非放行程序>` 例外），不拦；双引号收在路径中间的也查不到，例如 `"$HOME/bin"/x.sh`。

**被拦了怎么改**：换成仓库里的命令或 `orca` 命令。真要过渡，在**同一行**写 `STOPGAP(#工单号)`，指向一张没关的工单，规矩见 [ADR 0004](adr/0004-no-stopgaps-rules-enforced-by-programs.md)。单子关了、不存在、是 PR 或没查到，检查都会失败。

## 盘点：`pnpm run scripts:audit`

列出本机指定目录里要处理的脚本。只列，不删、不改；向 GitHub 查单子状态时只带单号，路径、文件名和内容都不出本机。

### 配置

放在账号配置目录下的 `script-audit.toml`：设了绝对路径的 `XDG_CONFIG_HOME` 时是 `$XDG_CONFIG_HOME/orca-board/script-audit.toml`，否则是 `~/.config/orca-board/script-audit.toml`，不跟 `ORCA_HOME` 走。目录名属于本机隐私，不进仓库。

```toml
# 必填：要查哪些目录，会一直查到最里层
directories = ["~/某目录"]
# 选填：其中不查的子目录
exclude = ["~/某目录/子目录"]
```

每一项都要是绝对路径，或以 `~/` 开头；项名拼错会报错。没有这份文件，就写明没配、没查。

带脚本扩展名的文件，或第一行以 `#!` 开头的文件算脚本。不跟软链接，跳过 `node_modules`、`.git`、`__pycache__`、`.venv`，也跳过嵌在里面的别的 git 仓库和工作目录。

### 什么会列出来

脚本前 20 行里写着 `STOPGAP(#工单号)`、单子没关、上次每周检查以后又没改过的，不列。

产品自己装的 `git`、`gh` 防泄露替身（`tools/install-shims.ts` 或 `orca setup`、`orca upgrade` 装的）会对照账号替身安装目录（`${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/`）里的安装记录（`install-record.json`）和快照的 SHA-256、版本核对；对得上的不列，不用加记号。没有安装记录（例如旧版装的、或用 `--install-dir` 装到别处的）、记录读不了或格式不对、位置不对、启动文件或快照被改过，一律照列并写明「替身被改过」；按默认位置重装一次就有新记录。只抄了文件头的普通脚本照旧按没有记号列。

其余都列，并写明原因：没有记号、新增、改过（多了或少了几行）、替身被改过，或者单子已关闭、不存在、是 PR、没核到。

处理办法：不用的删掉；还要用的开一张单，把记号写进文件头。

### 两种跑法

- **手动**：`pnpm run scripts:audit`，逐个列出，跟上次每周检查的记录比。不写任何文件，什么时候跑都行。
- **每周自动**：推送前的钩子 `.githooks/pre-push` 在防泄露检查通过以后顺带跑，离上次满 7 天才真查。屏幕上只说各类几个，完整结果和记录存在本机状态目录（`$XDG_STATE_HOME/orca-board/`，没设就是 `~/.local/state/orca-board/`）。最多 25 秒；没查完或出错就不更新记录，下次推送再查，不影响推送。

目录里只要有一个没权限读的文件，整次就算出错、不更新记录，以后每次推送都会再提示。处理办法是把它所在的子目录写进 `exclude`。
