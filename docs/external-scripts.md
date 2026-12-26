# 不让只在一台机器上的脚本长回来

写给开发这个仓库的人。编排的功能要放进产品，不放在某台机器自己的脚本里（照决定第 107、132 条，`#783`）。守着它的有两样：一道检查管仓库里的文字，一条命令盘点本机的脚本。

## 检查：`pnpm run check:external-scripts`

在 `pnpm run check` 里跑，查 git 跟踪的这几类文件：章程（`packages/charters/`，不含测试文件 `*.test.ts`，它们不会发给 AI）、默认编排表（`packages/host-runtime/src/config/` 下的 `.toml`）、根目录的 `AGENTS.md` 和 `CLAUDE.md`、`docs/`、`.github/workflows/`。

**会拦下的**，报出文件、行、列：

- 家目录或缓存目录下的脚本：以 `~/`、`$HOME/`、`$XDG_CACHE_HOME/` 这类写法或 `.cache/` 开头，以 `.sh`、`.py`、`.ts`、`.js` 等脚本扩展名结尾的路径。双引号在变量后面就收的写法（`"$HOME"/` 开头）也算。
- 家目录的绝对路径：`/home/` 或 `/Users/` 后面跟着账号名，再往下还有一级的，不看扩展名。

**不拦的**：只讲目录或配置文件的路径，例如 `~/.config/orca-board/config.toml`；产品自己装的东西，即防泄露替身目录 `orca-board-shims/` 和 `orca` 命令本身。放行名单只写在 `tools/quality/external-scripts/external-script-paths.ts` 一处。

**查不到的**：家目录下没有扩展名的可执行文件，写成 `~/` 开头时跟普通目录分不开，不拦。双引号收在路径中间的也查不到，例如 `"$HOME/bin"/x.sh`。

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

<!-- #1606 试验，不合入 -->
