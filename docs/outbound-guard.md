# AI 往 GitHub 发文字前的防泄露替身（`gh` 包装）

`tools/check-outbound-github.ts` 是 `gh` 的替身程序，由 `tools/install-shims.ts` 与 `git` 替身一起安装。把它挂到 `PATH` 里排在真 `gh`（如 `/usr/bin/gh`）前面后，无论是 Claude Code、`agy` 还是人在终端里调用 `gh`，都会先经过它：shell 已经把引号、heredoc、`$(...)`、变量全部展开成最终参数数组，替身只需要按参数检查，不需要做 shell 解析，也不需要分别登记两家 AI 的钩子。

## 检查范围与行为

- **只拦往 GitHub 发文字的命令**：`gh issue create|comment|edit`、`gh issue close|reopen`（带 `-c`/`--comment`）、`gh pr create|comment|edit|review`、`gh pr close|reopen`（带 `-c`/`--comment`）、`gh pr merge`（带 `--body`/`--body-file`/`--subject`）、`gh release create|new|edit|upload`、`gh gist create|edit`，以及符合任一条的 `gh api`：用写入方法，带字段、查询参数或自定义请求头，从文件或标准输入取内容（除写入方法外，写明 `-X GET` 也算）。别的已识别命令（只读 `gh`、不带外发文字的写命令如 `gh run rerun`/`gh run cancel`、`--help`、`--version`）经参数与绑定仓库校验后立刻交给真 `gh`；设置了绑定仓库（`ORCA_BOARD_BOUND_REPO`）且命令未显式指定目标仓库、本身又依赖当前目录仓库上下文（含带 `:owner/:repo` 或 `{owner}/{repo}` 占位符的 `gh api`）时，还会核对当前目录（保留 `GIT_DIR`/`GIT_WORK_TREE`/`GIT_COMMON_DIR`）的 git 远端（含 `url`、`pushurl` 与 `remote.<name>.gh-resolved`），非绑定仓库、未用 `gh-resolved=base` 锁到绑定仓库的多远端、无远端解析到绑定仓库或无法核对（如显式 `ORCA_BOARD_REAL_GIT` 无效）时直接拦下；非 git 目录（且未设 git 仓库环境变量）与零远端仓库放行。未识别的子命令、别名、扩展或参数照旧拦下。
- **绑定仓库曾用地址（`ORCA_BOARD_BOUND_REPO_ALIASES`）**：仓库迁移或改名过渡期，可设置 `ORCA_BOARD_BOUND_REPO_ALIASES`（逗号分隔，支持 `owner/repo`、`host/owner/repo`、HTTPS 与 SSH 写法），与 `ORCA_BOARD_BOUND_REPO` 构成同一绑定仓库的等价集合。每条别名必须与 `ORCA_BOARD_BOUND_REPO` 同 host；不同 host 一律视为配置错误，按 fail-closed 直接拒绝、不调用真 `gh`。二者都未设置时不开启绑定仓库拦截；只设置了非空 `ORCA_BOARD_BOUND_REPO_ALIASES` 但未设置 `ORCA_BOARD_BOUND_REPO` 时，替身同样按配置错误 fail-closed 直接拒绝、不调用真 `gh`。已设置 `ORCA_BOARD_BOUND_REPO` 时，`-R`/`--repo`、位置 URL、`GH_REPO`、`gh api repos/<owner>/<repo>/...`、当前目录 `git remote -v`（含 `insteadOf` 改写后）与 `gh-resolved` 只要全部落在该等价集合内即放行；其中 `gh-resolved` 非 `base`/`other` 的值无论简写 `owner/repo` 还是带 host 全称，一律按所在远端 URL 的 host 配对核对（值自身解析失败、显式 host 与所在远端 URL host 或绑定集合不匹配、远端无可用 URL host、或任一 `<远端 URL 的 host>/<owner>/<repo>` 落在等价集合外均拦下）。简写目标 `-R`/`GH_REPO` 会先按实际生效的 `--hostname`/`GH_HOST`（都没有才按 `github.com`）解析出完整仓库名再比对等价集合，落在集合外的任何仓库（含同组织下其他仓库或跨 host 同名仓库）仍照旧拦下。`ORCA_BOARD_BOUND_REPO_ALIASES` 中若出现空段（如 `a/b,,c/d`、`a/b,`）或非法仓库格式（如 `not-a-repo`、`foo bar`），替身同样按 fail-closed 直接拒绝、不静默忽略，也不调用真 `gh`。公开主干原话扣除也会在目标仓库属于该等价集合时匹配曾用地址对应的本地远端。
- **检查内容**：拼起 `--body`/`-b`、`--title`/`-t`、`--notes`/`-n`、`--comment`/`-c`、`--subject`、`--desc`/`-d`、`-f`/`-F`/`--field`/`--raw-field`、`-H`/`--header` 的值，`--fill` 及 `--fill --head` 对应的目标分支本地提交说明，加上 `--body-file`/`-F`/`--notes-file`/`--input`/`--recover`/`@文件`/`--add` 及 release 附件引用的文件内容；参数为 `-` 时读入标准输入（文件与标准输入均兼容 UTF-8 与 UTF-16 编码），检查通过后再原样转交给真 `gh`。标准输入是终端、又没写 `-` 时，不会吃掉终端输入。
- **从管道或重定向进来的内容**：
  - `gh gist create|new` 没给文件时，`gh` 会自己读标准输入。这时管道里的内容没写 `-` 也照样查，查过才发，字节不变。
  - 只有明确是终端才当终端；判断不出来，一律按「不是终端、会读」算。
  - 发文字的命令，没查过的标准输入不会交给真 `gh`，它收到的是空的。例如正文写在参数里、管道里又另有内容，或 `gh gist edit <编号>` 不给文件。标准输入是终端，或者就是已经当引用文件查过的那个文件（如 `--body-file /dev/stdin < 文件`）时，照旧接过去。
  - 登录、只读查询、只看说明（`--help`）这类不发文字的命令，标准输入照旧接过去。只要出现带值的写法（`--help=false`、`--help=0`、`-h=0` 等，不管值是什么），就不算只看说明，照常查：`gh` 认最后一次，可能真的会发。看整组命令的说明（`gh issue --help`、`gh --help issue`）只认 `gh` 自带的命令；别名、扩展和没登记的名字一律拒绝，因为 `gh <别名> --help`、`gh --help <别名>`、`gh --version <别名>` 都会真的执行别名。写在子命令前面的 `-h` 只有是整条命令最后一个词（`gh -h`、`gh issue -h`）才认，后面还有词就拒绝：`gh` 会把 `-h` 后面那个词吞掉，`gh -h pr list` 执行的可能是叫 `list` 的别名。`gh help <名字>` 不会执行，照旧放行。
- **标签名和文件名**：跟正文走同一套检查。
  - 标签名：`gh release create|new|edit|upload` 的第一个位置参数，和 `gh release edit --tag` 的值。
  - 文件名：release 附件、`gh gist create|new` 的文件、`gh gist edit --add` 的文件、`--attach` 的文件。只查路径最后一段，因为真 `gh` 只发这一段；目录名不查。`--body-file`、`--notes-file` 这类只发内容的，文件名也不查。
  - `文件#显示名`、`--attach 文件#说明` 里 `#` 后面的文字，以及 `gh gist create --filename` 的值，同样查。
  - 分不清 `gh` 会发哪个文件时拦下：release 附件或 gist 文件的路径里有通配符（`*`、`?`、`[`、`\`，`gh` 会自己展开；shell 先展开好的不受影响），或 `--attach` 的 `#` 有不止一种拆法、磁盘上都有对应文件。
- **提示不带出内容**：拦下时只说是标签名、第几个文件名，或第几个引用文件的第几行有问题。引用文件的路径过了同样的检查才会写出来；读不了的文件只给次序和错误码；认不出的参数不显示等号后面的值。
- **不依赖运行时的 `HOME` 与 `PATH`**：
  - 安装脚本会从可信路径解析并探针校验真 `gh`、真 `git`（供 `--fill` 读提交说明）、`node`、`gitleaks` 和本机私人词配置的绝对路径，将检查代码及依赖打包到账号级带版本的只读独立快照目录（默认 `${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/releases/<版本>/`，不跟 `ORCA_HOME` 走），把全部路径与快照完整 SHA-256 写死进启动文件，运行时校验快照完整性，不直接跑主检出里的 `tools/`。
  - 缺少任何一项必需的绝对路径（`ORCA_BOARD_REAL_GH`、`ORCA_BOARD_GITLEAKS_BIN`、`ORCA_BOARD_PRIVATE_GITLEAKS`，以及 `--fill` 时的 `ORCA_BOARD_REAL_GIT`；设置了 `ORCA_BOARD_BOUND_REPO` 且命令依赖当前目录仓库上下文时，显式指定的 `ORCA_BOARD_REAL_GIT` 也须有效且非替身，未设置时从 `PATH` 查找非替身真 `git`）时，替身直接报错并提示运行 `node tools/install-shims.ts` 重装，不会悄悄退回按 `HOME` 或 `PATH` 推导。
- **查法与兜底**：通过共享扫描逻辑统一调用 `gitleaks stdin --redact --ignore-gitleaks-allow`（空工作目录隔离 `.gitleaksignore`，并对标点/中文边界附带仅用于扫描的规整副本）扫两遍——默认规则一遍、本机私人词配置一遍，同时对照本机哈希原话库检查全部外发文字是否夹带交办人原话。任意一项命中即以非 0 退出，不调用真 `gh`；`gitleaks` 不可执行、缺私人词配置、引用文件读不了、原话库等锁超时或不可用时，发文字命令同样按 fail-closed 拦下，别的命令不受影响。
- **防递归保护**：安装时会自动跳过已有替身发现真 `gh`；运行时超过递归上限直接中止，真 `gh` 的输出与退出码原样透传。

## 前置准备

1. 在 `orca-board` 仓库内执行一次 `pnpm install`（确保依赖就绪，Node 版本与 `.node-version` 一致）。
2. 安装固定版本 `gitleaks`（`tools/install-gitleaks.sh`），确保 `gitleaks` 在 `PATH` 里（或安装时用 `--gitleaks-bin` 指定）。
3. 按 [privacy-words.md](privacy-words.md) 在本机账号配置目录下准备好 `gitleaks-private.toml`（设了绝对路径的 `XDG_CONFIG_HOME` 时在 `$XDG_CONFIG_HOME/orca-board/`，否则在 `~/.config/orca-board/`；也可通过 `ORCA_BOARD_PRIVATE_GITLEAKS` / `--private-config` 指定）。
4. 确认本机 `PATH` 中 `~/.local/bin` 排在真 `gh` 所在目录（Linux 常见 `/usr/bin`，macOS Apple Silicon 常见 `/opt/homebrew/bin`、Intel 常见 `/usr/local/bin`）前面。 <!-- STOPGAP(#1705) -->

## 安装与升级替身

在 `orca-board` 仓库根目录运行安装脚本（会同时生成 `~/.local/bin/gh` 与 `~/.local/bin/git` 两个启动文件并安装独立版本快照，不再手抄启动文件）：

```bash
node tools/install-shims.ts
```

需要自定义路径时运行 `node tools/install-shims.ts --help` 查看全部选项（`--install-dir` 不能指向 `orca-board` 默认的配置、数据或状态目录及其子目录）。升级替身或路径变动后，重新运行同一条命令即可。

### macOS 与 Homebrew 目录放行条件

macOS 上按同一条 `node tools/install-shims.ts` 命令安装即可，无需手工指定 `--real-gh` 或 `--real-git`（先确认 `~/.local/bin` 在 `PATH` 中排在 `/opt/homebrew/bin` 与 `/usr/bin` 前面）。 <!-- STOPGAP(#1705) -->

Apple Silicon 上 Homebrew 的 `/opt/homebrew/bin` 默认权限为 `0775`、属组 `admin`。安装脚本保持「只放行只有 `root` 和当前账号能写的路径」这一边界，会经本机 `/usr/bin/dscl` 与 `/usr/bin/plutil` 核对目标组（含 `admin` 与 `gid=0` 的 `wheel`）的全部成员（含直接成员、`GroupMembers` UUID、主组与嵌套组，且校验实际生效的 `SearchPath` 与 `SearchPolicy` 仅为 `/Local/Default`、不含系统动态计算组）： <!-- STOPGAP(#1705) -->

- `admin` 组内仅含 `root` 与当前账号时，自动放行 `/opt/homebrew/bin/gh`； <!-- STOPGAP(#1705) -->
- 组内存在其他账号（多管理员共用机器等）或无法查清组成员时，照旧拒绝并在报错中标明具体目录与组名（需用 `chmod g-w` 收紧权限，或改用 `--real-gh <绝对路径>` 显式指定可信路径）。详细说明见 [push-guard.md](push-guard.md#macos-安装说明与-homebrew-目录放行条件)。

### 从旧位置迁过来

旧版替身快照默认装在 `${XDG_DATA_HOME:-$HOME/.local/share}/orca-board/shims/`，现在默认迁至账号级独立目录 `${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/`。在仓库根目录运行一次 `node tools/install-shims.ts`（不传 `--bin-dir` 或传默认的 `~/.local/bin`），脚本会先在新位置装好快照并原子切换 `~/.local/bin/gh`、`~/.local/bin/git`，再自动删掉旧的 `orca-board/shims/` 目录（不碰 `orca-board/` 下其他文件）。

迁移完成后，输出中会明确列出旧位置路径、新位置路径以及「旧位置已清掉」；若本次传了非默认 `--bin-dir`，旧位置不会被删，输出会提示不传 `--bin-dir` 重装一次即可迁走；若因权限删除失败，新启动文件已生效，脚本会非 0 退出并给出旧路径和手动删除命令。迁完后再次运行不会再打印迁移提示。

## 交办人原话库、预建与放行码

`gh` 替身与 `git` 替身共用同一份本机哈希原话库（默认位于 `${XDG_CACHE_HOME:-$HOME/.cache}/orca-board/owner-quote/`，只存哈希不存明文；装好替身后可运行 `node "${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/current/owner-quote.mjs" update` 提前预建）。

### 扣掉目标仓库公开主干上已有的段落

- **扣哪份 `main`**：只认当前目录所在仓库里、网址指向 `gh` 目标仓库的那个远端（`https`、`git@host:owner/repo.git`、`ssh://` 写法都认；未传 `-R`/`--repo` 且未设 `GH_REPO` 时，若当前仓库只有 `origin` 一个远端则认 `origin`）本地记录的 `refs/remotes/<远端名>/main`。对应公开段哈希索引（`public-main.sqlite`）只存哈希与数字，不存明文和路径。
- **什么算原样有**：按原话检查同款切词，外发文字里一段连续的词原样连续出现在该 `refs/remotes/<远端名>/main` 某个**已跟踪**文本文件里，且不少于 `20` 个单位（`prose` 和 `raw` 两趟都扣），这一段就不算原话；不足 `20` 个单位的短公开词组**不扣**。
- **什么时候不扣**：不在 git 仓库里、当前仓库找不到指向目标仓库的远端、没有 `refs/remotes/<远端名>/main` 引用、句子只在本地未推提交或远端非 `main` 分支里、`-R` 发往别的仓库、以及不足 `20` 个单位的短公开词组，一律**不扣**，照原话规则拦。

被原话检查拦下时，替身会打印一个放行码（`ORCA_BOARD_OWNER_QUOTE_PASS=<放行码>`）。先改写再发；确认是误拦，请交办人看过、由交办人带着放行码再发，AI 不要自己带（[ADR 0024](adr/0024-thin-layer-and-team-on-herdr-core.md)）。放行码只认这一次的命令参数、实际要发的文字（含 `--body-file`、标准输入、`--fill` 与 `--recover`）、显式指定的目标（`-R`/`--repo`、`GH_REPO`、`GH_HOST`）以及本地分支/PR 上下文（改 git 远端或 `gh` 默认仓库不会让旧码失效）；由交办人保持原命令和内容不变、带上该环境变量重试，即可放行原话这一项，密钥与本机私人词仍照常检查。详细说明见 [push-guard.md](push-guard.md#交办人原话库首次预建与放行码)。

## 安装后自检

```bash
# 确认命中的是替身
command -v gh

# 非发文字命令应直接透传给真 gh
gh --version
```

## 已知绕过方式

替身靠 `PATH` 拦截 `gh` 调用，以下方式不会经过它，需知晓边界：

- 直接用绝对路径调用真 `gh`（例如 `/usr/bin/gh issue create ...`）。
- 不用 `gh`，改用 `curl`、脚本或别的程序直接调 GitHub 接口。
