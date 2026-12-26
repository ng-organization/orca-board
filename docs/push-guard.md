# 本机所有仓库推代码前的防泄露替身（`git` 包装）

`tools/git-push-shim.sh` 与 `tools/check-git-push.ts` 组成 `git` 替身，由 `tools/install-shims.ts` 统一安装（同时装 `git` 和 `gh` 两个替身）。装进 `PATH` 里排在真 `git`（如 `/usr/bin/git`）前面后，本机任何仓库执行 `git push` 都会在推出去前自动用 `gitleaks` 查一遍密钥和隐私，同时保持日常 `git` 命令的速度，也不弄坏各仓库自己的钩子。

## 工作方式与范围

- **统一清洗环境与逐参数校验**：
  - 调用真 `git` 前（含查别名、查 `remote.<name>.url`、`pre-push` 抽提交、`push` 执行与直通）统一按 `@orca-board/outbound-args` 的唯一环境变量白名单清洗，只传跑 `git` 必需的变量（`HOME`、`PATH`、终端与语言、`SSH_AUTH_SOCK` 等 SSH 代理、GPG/SSH 签名、严格正例白名单校验后的 `EDITOR`/`VISUAL`/`GIT_EDITOR`/`GIT_SEQUENCE_EDITOR`、作者/提交者身份、`GIT_TERMINAL_PROMPT=0|1`、代理/CA）；会改写行为的受禁变量（`GIT_CONFIG`、`GIT_CONFIG_COUNT`/`PARAMETERS`/`KEY_*`/`VALUE_*`、`GIT_DIR`、`GIT_COMMON_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_SSH*`、`GIT_PAGER`、`GIT_EXTERNAL_DIFF`、`GIT_ASKPASS` 及白名单外的编辑器变量取值等）在 guard 模式（交办人替身）下均**明确拒绝并提示**（不悄悄丢弃）。例外：`GIT_CONFIG_PARAMETERS` 整个等于 `'safe.bareRepository=explicit'` 时放行并原样传给真 `git`，别的值照旧拦（照决定第 136 条）；Claude Code 会给只读命令加上它，它只会让 `git` 更严。角色在用或带了只许推本机记号时，另外把 `ORCA_ROLE`、`ORCA_ROLE_BRANCH`、`ORCA_BOARD_PUSH_LOCAL_ONLY` 带给真 `git`，仓库自己的钩子才认得出角色与只许推本机限制。
  - 命令行上的 `--config-env`、`--exec-path`、`--git-dir`、`--work-tree`、`--bare` 一律拒绝；`-c` 仅精确比对窄 `(key, value)` 白名单（`gh` 调 `git` 所需的 `credential.helper` / `credential.https://<host>.helper` 等于空值、`!gh auth git-credential` 或安装时写死的受信任 `gh` 绝对路径，绝不放行 `/tmp` 或含 `.`/`..` 的任意路径；以及关闭外部执行的精确对 `core.hooksPath=/dev/null`、`core.fsmonitor=false`、`core.pager=cat`、`core.sshCommand=false`、`core.quotepath=false`、`diff.noprefix=false`），其余 `-c` 一律拒绝；带白名单 `-c` 的 `push` 仍照常走防泄露扫描。
  - 不再保留按子命令名整条原样放行的快速通道：bash 层仅对无子命令（裸 `git` 或只带安全全局参数）、无子命令退出项（`-v`/`--version`/`-h`/`--help`/`--html-path`/`--man-path`/`--info-path`）与逐 token 命中安全白名单的 `rev-parse` 免启 Node（执行前同样先核对无受禁环境变量、编辑器变量在安全白名单内，并按白名单清洗环境；其中会原样保留 `ORCA_ROLE`、`ORCA_ROLE_BRANCH`、`ORCA_BOARD_PUSH_LOCAL_ONLY`、`CLAUDE_CONFIG_DIR`、`AGY_SWAP_HOME`、`AGY_SWAP_GEMINI_DIR`，未设时不凭空出现；这条路上只有启动脚本里点名的变量会让它转进 Node 检查，白名单和点名之外的其余变量直接清掉、不提示），其余全部子命令与参数（含带受禁环境变量、或编辑器变量取值不在安全白名单内的调用）一律进入 TypeScript 对照从 `git` 帮助机械生成的选项表做 fail-closed 校验。
- **不依赖运行时的 `HOME` 与 `PATH`**：
  - 安装脚本会在安装时从系统可信路径发现真 `git`、真 `gh`、`bash`、`node`、`gitleaks` 和本机私人词配置的绝对路径（不继承调用方的 `ORCA_BOARD_REAL_*` 环境变量，跳过相对路径段，核对属主为 root 或当前账号且无 other 或共享组写权限，并对 `git`、`gh`、`bash`、`node`、`gitleaks` 做版本/检出探针校验），全部写死进启动文件，启动文件与快照钩子的 shebang 也写死为真实 `bash` 绝对路径。
    - 组可写目录（如 `0775`）的信任边界在 Linux 与 macOS 一致——只放行「只有 `root` 和当前账号能写」的路径：Linux 经 `/etc/group` 与 `/etc/passwd` 确认当前账号独占私有组（UPG）或 `root:root`；macOS 经 `/usr/bin/dscl` 与 `/usr/bin/plutil` 从本地目录服务核对目标组（含 Homebrew 的 `admin` 以及 `gid=0` 的 `wheel`）的所有可写成员（含直接成员、`GroupMembers` UUID、主组是该组的账号以及递归展开的 `NestedGroups`，同时校验实际生效的 `SearchPath` 与 `SearchPolicy` 仅含 `/Local/Default`、不含 `everyone`/`localaccounts` 等系统动态计算组），确认仅含 `root` 与当前账号时放行，包含其他账号、存在异常重复或查不清时一律拒绝并写明目录与组名。
  - 别的项目跑测试时换掉 `HOME`（例如指向空临时目录）或把 `PATH` 收窄到只剩替身目录，非推送命令仍照常执行，推送仍按写死的路径正常检查。
  - 启动文件缺了任何一项必需的绝对路径（`ORCA_BOARD_REAL_GIT`、`ORCA_BOARD_NODE_BIN`、`ORCA_BOARD_GITLEAKS_BIN`、`ORCA_BOARD_PRIVATE_GITLEAKS`）时，替身直接报错并提示重装，不会悄悄退回按 `HOME` 或 `PATH` 推导。`ORCA_BOARD_REAL_GH` 未设置时 `git` 替身照常运行（仅不额外放行指向自定义 `gh` 的 `-c credential.helper`，也不会跳过推往私有仓库的私人词检查）；一旦设置了 `ORCA_BOARD_REAL_GH`，就会与 `ORCA_BOARD_REAL_GIT` 走同一套属主、写权限与非替身核对（包括裸跑 `tools/check-git-push.ts`），无效或不可信时直接报错拒绝并提示重装。
- **版本化只读快照与完整性校验**：
  - 安装脚本把检查脚本和它们的依赖（`zod` 等）打包成仅依赖 Node 内置模块的独立产物，写入账号级带版本的独立目录（默认 `${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/releases/<版本>/`，不跟 `ORCA_HOME` 走），收紧全部文件与目录为只读（`0444`/`0555`），把整个快照目录的完整 SHA-256 摘要写死进启动文件（`ORCA_BOARD_SHIM_DIGEST`），再原子更新启动文件与 `current` 软链。
  - 只有推送用得上的部分（前提检查、扫密钥和私人词、查交办人原话、私有仓库判断）单独拆在 `tools/guard/git-push/checked-push.ts` 里，入口 `tools/check-git-push.ts` 只在要推送时才动态装载它；装载不上就当场拦下不推并提示重装。不推送的命令不装载这一块；进了 Node 的每条命令照旧都查递归层数、钉死的真 `git`、可信 `gh` 路径，并做参数校验和角色推送判断（含只许推本机）。
  - 推送时（含直接从快照里的 `pre-push` 钩子进来）实时核对快照全目录 SHA-256，快照被改动或损坏会拦下不推并提示重装，不推送的命令不核这一项；重新运行安装脚本会核对已有同名快照的内容哈希与只读权限，发现异常时原子替换为干净快照。
  - 替身运行时不读取主检出里随时在变的 `tools/` 代码和 `node_modules`，因此主检出拉新代码但尚未跑 `pnpm install` 时，不会拖挂整台机器上其他仓库的 `git push`。
  - 升级替身需要显式重新运行安装脚本。
- **只在 `push` 时查提交**：
  - 核对写死的 `gitleaks` 与本机私人词配置可读且含 `[[rules]]` 规则；缺任何一样立刻拦下，别的 `git` 命令不受影响。
  - 推之前先查出当前仓库原本生效的 `pre-push` 钩子，再用 `-c core.hooksPath=...` 临时注入已安装快照里的 `git-push-hooks/pre-push` 调真 `git push`，让 Git 自己算出精确的 `(local_ref, local_sha, remote_ref, remote_sha)`。
  - 查法同 `.githooks/pre-push`：删分支跳过；其余一律只查远端还没有的提交，**哪些算远端已有，以远端当场的回答为准**，本地记的 `refs/remotes/<远端名>/…` 只用来问远端，不当依据（见下面「怎么问远端」）。由共享扫描逻辑调真 `git` 提取提交说明和改动内容，交给 `gitleaks`（空工作目录隔离 `.gitleaksignore`，并附带标点规整副本）跑默认密钥规则和本机私人词规则各一遍，同时对照本机哈希原话库检查本次新带出去的提交说明、作者和提交者的名字和邮箱、新增改动行、新增/重命名文件路径、分支名、标签名，以及附注标签的说明和打标签的人的名字和邮箱，是否夹带交办人原话；任意一项命中即以非 0 退出中止推送（报错只点出提交、文件和行号，不打印原话和对话文件路径）。
  - **怎么问远端**：
    - 对 git 传给钩子的**推送网址**（不是远端名）跑一次 `git fetch --negotiate-only`，拿 `refs/remotes/<远端名>/` 下的提交去问，远端答「有」的才跳过不查。不下载、不写引用，也不写 `FETCH_HEAD`；同一次检查只问一次，密钥、私人词和原话共用这份回答。给远端换过网址、本地造了跟踪引用时，远端没有的提交照样会查。读本地历史时不认替换引用（`refs/replace`）和 `.git/info/grafts`，也不用 git 的两种本地缓存（`commit-graph`、`multi-pack-index`），查的就是真要推出去的提交。例外：有人手工改坏本地对象库、让同一个提交号存了两份不同内容时，查的和推的可能不是同一份。
    - 登录方式跟这次推送一样（仓库配置的 `credential.helper`、`core.sshCommand` 照常生效），但不弹任何输入框，最多等 15 秒。
    - **问不出来就查全部历史，会比平常慢**：先拿本地记着的全部远端分支去问；没问出来，再只拿远端的主干问一次，并列一遍远端的分支和标签来认，合起来最多 15 秒。还问不出来（断网、没权限、超时、git 版本太老没有 `--negotiate-only`），或网址会被 `insteadOf` 再改写到别处时，只扣掉 git 这次报来的那个远端提交（要更新的分支在远端的位置），其余全部历史都查，并在标准错误里说明「问不到远端……查全部历史」，带上 git 的报错。报错里只留普通的词，网址、路径、登录名、口令、主机名、地址、端口都遮成 `***`。远端是空的也查全部历史，说的是「没有共同的历史」。这时可能列出早就公开的旧内容：先恢复网络或登录再推，不用急着改历史。
    - 直接推网址，或推送网址跟 `remote.<远端名>.url` 对不上（比如单独配了 `pushurl`）时不问，同样只扣掉 git 报来的那个远端提交，其余都查，也会说明原因。
    - **边界**：远端答「有」只表示它存着这个提交，不表示在它的哪个分支上。同一族 fork 共用存储、强推清掉的旧提交，都可能答「有」。
  - **推往私有仓库与扫描范围**（照决定第 106 条）：
    - **私有仓库跳过私人词，密钥和原话照查**：本机 `git` 替身把经核对可信的 `ORCA_BOARD_REAL_GH` 传给注入的 `pre-push` 钩子（不回退使用 `PATH` 里的 `gh`，防止伪造 `gh` 绕过）。若本次推送目标 URL 是显式指向 `github.com` 的 HTTPS / SSH / SCP 远端，且 `gh repo view github.com/<owner>/<repo> --json visibility,nameWithOwner,url`（固定 `GH_HOST=github.com`、超时 6 秒）返回合法 JSON、`nameWithOwner` 与 `url` 主机均匹配目标且 `visibility` 为 `PRIVATE`，则跳过本机私人词规则，但**默认密钥规则和交办人原话检查照常执行**。
    - **判断不了就照旧拦（fail-closed）**：缺 `ORCA_BOARD_REAL_GH`、远端不是 `github.com`（如别家主机、本地裸仓库、`http://` 或裸 `owner/repo`）、`gh` 退出码非 0、超时、输出超长/非 JSON/缺少可见性或返回非 `PRIVATE`（含 `PUBLIC`、`INTERNAL` 及未知值）、或返回的仓库名/主机不匹配时，一律照旧跑本机私人词检查并拦下。推往公开仓库的 `git push` 与 `gh` 替身发文字均保持原样、照旧拦截私人词。
    - **当前扫描范围**：`gitleaks`（默认密钥规则与本机私人词规则）当前扫的是改动文件的**整份文件**内容（`extractPrePushFiles` 经 `extractGitRangeContent` 用 `git diff-tree` 列出新增/修改/重命名/复制/类型变化的文件后，通过 `git cat-file blob` 取回整份 blob，不只扫 diff 里的新增行；此外还会扫提交信息、作者/提交者信息、重命名路径、引用名及附注标签内容（含打标签的人））。这是有意保留的做法而非只扫新增行，以免只靠 diff 上下文漏掉跨行或历史已留在改动文件里的秘密、或引发误判；因此旧行里本来就有的词只要本次提交碰到了该文件，在非私有或无法确认私有的仓库里仍会被扫到并拦下。交办人原话检查只扫本次新带出去的新增行、提交说明、作者和提交者的名字和邮箱、新增/重命名文件路径、分支名、标签名，以及附注标签的说明和打标签的人的名字和邮箱。
    - **提交和附注标签还按对象原文查**：用 `git log`、`git cat-file` 读到的文字照样查；此外直接读对象的原始字节，按对象自己的编码标记解（没有标记按 UTF-8），另外单独查，不跟前一份拼在一起。标记可能写错，所以按 UTF-8 读出来不一样的也查；标记是 ISO-8859-1 这类单字节编码、字节又不是 UTF-8 的，再按 GB18030 查一遍。解不出来的当场拦下，说明是哪个提交或标签、为什么，不带出内容：编码名认不得、字节跟标记对不上（包括标着 US-ASCII 却有非英文字节）、标记写成 UTF-16、没有标记又不是合法 UTF-8。`CP936`、`latin-1` 这两种写法认不得，会被拦，提交时改用 `GBK`、`ISO-8859-1`。
    - **已知边界**：
      - `sanitizeGitEnv` 不放行 `GH_TOKEN` / `GH_CONFIG_DIR`，调用 `gh` 校验仓库可见性需靠配置文件或钥匙串登录（Linux 服务器需留意）。
      - SSH 主机别名与带账号名的 `https://` URL 无法确认为 `github.com`，一律照旧拦；`core.sshCommand` / SSH `HostName` 属于信任边界（照决定第 70 条）。
  - 缓存被其他进程长时间占锁超时或原话库不可用时一律按 fail-closed 拦下推送，不静默放行，也不放松现有的密钥与私人词检查。
- **角色推送只许改写自己那条分支**：
  - 环境里有 `ORCA_ROLE`（不为空）就是角色在推，自己那条分支的名字由 `ORCA_ROLE_BRANCH` 给。没有 `ORCA_ROLE` 就是人在推，不受这条影响。
  - 改写自己的分支写 `git push --force-with-lease origin <自己的分支>`。`ORCA_ROLE_BRANCH` 没给时，`--force-with-lease` 一律拦；替身不拿签出的分支去猜。
  - 强推、删远端分支或标签、改动已有的标签、整库推、通配符推、直接推主干、`--no-verify`、认不出来的写法（含缩写的选项）一律拦。仓库设置会替这条命令补上的强推、删除、整库推、推主干，同样拦。
  - `--force-with-lease` 推别的分支、推到直接写网址或路径的远端、顺带推标签或子模块，也拦。
  - 仓库设置里没有写的那个远端名、读不出推送设置，按拦处理。
  - 别的普通推送照旧，包括设置把它带到别人分支的。
  - 主干指 `main`，加上本地记着的远端主干名（`refs/remotes/<远端>/HEAD`），没有这条记录就只认 `main`。
  - 判断只有一份，是 `@orca-board/outbound-args` 的 `judgeGitPush`。替身看命令和仓库设置时判一次，推送前钩子收到 `git` 真要更新的分支时再判一次。防泄露检查一道不少。
- **带只许推本机记号的角色，推到本机以外一律拒**：
  - **变量名与取值**：环境变量 `ORCA_BOARD_PUSH_LOCAL_ONLY`。设为 `1` 时开启「只许推本机」（单独生效，不依赖 `ORCA_ROLE` 是否同时设置；与 `ORCA_ROLE` 同时存在时两道检查一并生效，放行后照常跑防泄露扫描与角色分支检查）。未设置或设为空字符串 `""` 视为没带记号，行为与平常完全一致；设为其他非空值（如 `0`、`true` 等）一律按无法识别拒绝推送，不静默当成未设置放行。只限制 `git push`，`fetch`、`pull`、`clone`、`status`、`diff`、`log`、`rev-parse` 等取代码和看状态的命令不受影响。
  - **启动前找全全部目标地址**：在启动真 `git push` 之前（含展开别名、全局 `-C <目录>`、`--repo=<目标>` 及 `--` 后的位置参数），替身先找出本次推送实际要去的所有目标地址——没写远端时按 Git 推送默认顺序（`branch.<当前分支>.pushRemote` → `remote.pushDefault` → `branch.<当前分支>.remote` → 唯一远端或 `origin`，当前分支经 `symbolic-ref -q HEAD` 识别，含尚未产生提交的分支）确定；目标是已配置远端名时，若设了 `remote.<name>.pushurl` 只看全部 `pushurl`（不看仅取代码用的 `url`），未设 `pushurl` 则看全部 `remote.<name>.url`，并计入生效的 `url.<base>.pushInsteadOf` 与 `url.<base>.insteadOf` 改写；目标是直接写的地址或路径时同样按 Git 规则（按各 `<base>` 首次出现的次序归并，含空 `<base>` 与空前缀）先计入 `pushInsteadOf` / `insteadOf` 改写。全部目标地址都确认为本机路径才放行，并在注入的 `pre-push` 钩子里对真 `git` 传来的推送地址再核对一次。非推送命令走快速通道时原样保留 `ORCA_ROLE`、`ORCA_ROLE_BRANCH`、`ORCA_BOARD_PUSH_LOCAL_ONLY`、`CLAUDE_CONFIG_DIR`、`AGY_SWAP_HOME`、`AGY_SWAP_GEMINI_DIR`（未设时不出现）；进 Node 的非推送直通路（`passthrough`）保留非空的 `ORCA_ROLE`、`ORCA_ROLE_BRANCH`、`ORCA_BOARD_PUSH_LOCAL_ONLY` 以及三个找对话目录的变量 `CLAUDE_CONFIG_DIR`、`AGY_SWAP_HOME`、`AGY_SWAP_GEMINI_DIR`；转交仓库自身 `pre-push` 钩子以及经 `gh` 替身起真 `gh` 时也保留 `ORCA_BOARD_PUSH_LOCAL_ONLY`，钩子或真 `gh` 里再经替身推同样受限。这些变量空值等于没带，接变量的地方别赋空值。只要任一地址不在本机或无法识别，整次拒绝，排在前面的本机裸仓库也不会被写入任何引用。
  - **什么算本机路径（正例白名单，其余一律拒）**：只放行非空且能确认为本机文件系统路径的目标——绝对路径 `/...`（不含 `//...` 网络共享路径）、显式相对路径 `./...`、`../...`、`.`、`..`，以及不带远端主机的 `file:///...` 或 `file://localhost/...`；**挂载在本机目录上的网络盘也算本机路径**（替身只按路径写法判断，不区分底层挂载类型）。凡带其他协议头（`https://`、`http://`、`ssh://`、`git://` 或任意 `scheme://`）、带 `file://<非本机主机>/...`、带 Git 远端辅助传输协议 `transport::address`（含 `::`，哪怕后面是本机路径）、第一个 `/` 前含 `:` 的 SCP 写法（`git@host:path` 或裸 `host:path`）、不带 `./` 或 `../` 前缀的裸名字（包括正好等于某条 `url.<base>.pushInsteadOf` / `url.<base>.insteadOf` 改写前缀的未配置裸名字）、未配置的远端名、空地址、开启子模块递归推送（命令行 `--recurse-submodules=on-demand|only`，或仓库配置了 `push.recurseSubmodules=on-demand|only`、`submodule.recurse=true` 且未在命令行用 `--no-recurse-submodules` 等关闭）、配置了外部 `remote.<name>.vcs` 或自定义接收程序 `remote.<name>.receivepack`、或读不出仓库配置的情形，一律拒绝。
  - **拒了找谁**：替身以非 0 退出码拦下，并在标准错误写明 `已拦下 git push`、因只许推本机限制被拒，以及**需要往外推请交给负责人或工人推送**。
- **保留仓库自己的钩子**：
  - 非 `push` 命令完全不碰 `core.hooksPath`，仓库的 `pre-commit`、`commit-msg` 等钩子照常原生运行。
  - `push` 过完防泄露检查后，恢复 `GIT_CONFIG_PARAMETERS` 并把原参数与标准输入原样转交给仓库自己的 `pre-push` 钩子（无论是局部 `core.hooksPath` 如 `.githooks`/husky，还是默认 `.git/hooks/pre-push`）。
  - 即使传了 `git push --no-verify`，防泄露检查仍会执行（只跳过仓库自己的 `pre-push` 钩子）。角色在推时不能用 `--no-verify`。
  - 别在仓库自己的 `pre-push` 里再推一次，那一次不过检查。
- **防递归保护**：安装时会自动跳过已有替身发现真 `git`；运行时超过递归上限会直接中止。

## 推送前先跑本机快速检查

在 `orca-board` 仓库推代码时，推送前的钩子（`.githooks/pre-push` 调 `tools/quality/push/pre-push-hook.ts`）会在防泄露检查通过后自动跑这套检查；想先看结果时，才在仓库或工作副本根目录手敲 `node tools/quality/push/check-push.ts`（见决定第 181 条）。检查跑不起来或超时（180 秒）会提示并放行，照样推，GitHub 上还会查；只有确实查出毛病才拦下。它会并发对跟 `origin/main` 分叉后改过且仍在盘上的代码文件跑 `eslint`，同时跑死代码（`knip`）、重复率（`check-dup`）、目录布局（`check-layout`）、词汇表（`check-glossary`）、模块依赖边界（`depcruise`）以及根工程与看板两遍 `tsc --noEmit` 类型检查；前面有步骤没过也会把其余步骤跑完，最后一次列出所有未通过的步骤、文件位置与修法。整套测试、全仓分批 `lint` 与其余检查不在本命令里，照旧留在 GitHub 上跑。请直接用 `node tools/quality/push/check-push.ts` 执行，不要经过 `pnpm` 启动（`package.json` 里的 `check:push` 只是简称）：`pnpm` 启动时可能改动依赖目录，工作副本借用别处的依赖时会把那份共享依赖写坏。

## 前置准备

1. 在 `orca-board` 仓库内执行一次 `pnpm install`（确保依赖就绪，Node 版本与 `.node-version` 一致）。
2. 安装固定版本 `gitleaks`（`tools/install-gitleaks.sh`），确保 `gitleaks` 在 `PATH` 里（或安装时通过 `--gitleaks-bin` 指定）。
3. 按 [privacy-words.md](privacy-words.md) 在本机账号配置目录下准备好 `gitleaks-private.toml`（设了绝对路径的 `XDG_CONFIG_HOME` 时在 `$XDG_CONFIG_HOME/orca-board/`，否则在 `~/.config/orca-board/`；也可通过 `ORCA_BOARD_PRIVATE_GITLEAKS` / `--private-config` 指定）。
4. 确认本机 `PATH` 中 `~/.local/bin` 排在真 `git` 所在目录（如 `/usr/bin`）前面。

## 怎么安装与升级

在 `orca-board` 仓库根目录运行安装脚本（不再手抄启动文件；会同时安装 `~/.local/bin/git` 和 `~/.local/bin/gh` 两个启动文件，并把版本快照装进账号级目录 `${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/releases/<版本>/`）：

```bash
node tools/install-shims.ts
```

需要覆盖默认路径时可传参（运行 `node tools/install-shims.ts --help` 查看完整选项；`--install-dir` 不能指向 `orca-board` 默认的配置、数据或状态目录及其子目录，否则安装脚本会直接拒绝并提示新位置）：

```bash
node tools/install-shims.ts \
  --bin-dir ~/.local/bin \
  --install-dir ~/.local/share/orca-board-shims \
  --private-config <账号配置目录>/gitleaks-private.toml
```

仓库里的替身检查代码更新、或本机 `node` / `git` / `gh` / `gitleaks` / 私人词配置路径有变动时，重新执行 `node tools/install-shims.ts` 即可原子切换到新版本。

### macOS 安装说明与 Homebrew 目录放行条件

1. 先按前置准备装好固定版本 `gitleaks` 并准备好 `gitleaks-private.toml`，确认 `~/.local/bin` 在 `PATH` 中排在 `/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin` 前面。 <!-- STOPGAP(#1705) -->
2. 在仓库根目录直接运行 `node tools/install-shims.ts`，无需手工指定 `--real-git` 或 `--real-gh`；安装脚本会自动发现系统真 `git` 与 Homebrew 安装的真 `gh`（如 Apple Silicon 上的 `/opt/homebrew/bin/gh`）。 <!-- STOPGAP(#1705) -->
3. **Homebrew 目录何时放行**：Apple Silicon 上 `/opt/homebrew/bin` 默认属主为当前账号、属组 `admin`、权限 `0775`。安装脚本会通过本机 `/usr/bin/dscl` 检查 `admin` 组的全部成员（含主组、直接成员、UUID 与嵌套组）： <!-- STOPGAP(#1705) -->
   - 本机仅使用本地目录（实际生效的 `SearchPath` 及当前 `SearchPolicy` 对应路径仅为 `/Local/Default`）且 `admin` 组里只有 `root` 和当前账号时，自动放行；
   - 若组里还有其他账号（例如多管理员共用一台 Mac）、包含系统动态计算组，或目录服务查不清组成员，会拒绝自动发现并点出具体目录与组名（不放松检查；此时需按报错用 `chmod g-w` 收紧目录组写权限，或改用 `--real-gh <绝对路径>` 显式指定可信路径）。

### 从旧位置迁过来

旧版安装脚本默认把快照装在 `${XDG_DATA_HOME:-$HOME/.local/share}/orca-board/shims/`（位于 `orca-board` 数据目录内）。现在默认位置已改为账号级独立目录 `${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/`。

在仓库根目录直接再跑一次默认安装命令即可自动迁移：

```bash
node tools/install-shims.ts
```

安装脚本会先在新位置落盘只读快照并原子替换 `~/.local/bin/git`、`~/.local/bin/gh`，随后检测到旧位置 `orca-board/shims/` 存在时自动放开只读权限并删掉它（只删 `shims/`，不碰 `orca-board/` 下的数据库、备份等其他文件）。你会看到类似下面的输出：

- `安装根目录` 与 `快照目录` 指向新位置 `<XDG 数据目录>/orca-board-shims/...`；
- `旧位置迁移：发现旧位置 <XDG 数据目录>/orca-board/shims，已迁至新位置 <XDG 数据目录>/orca-board-shims，旧位置已清掉`。

补充说明：

- 只有更新默认位置的启动文件（未传 `--bin-dir`，或显式传入 `<HOME>/.local/bin`）时才会清理旧位置；传了其他 `--bin-dir` 时会保留旧位置，并在输出中提示不传 `--bin-dir` 重装一次即可迁走。
- 如果旧位置因父目录权限原因删除失败，启动文件此时已经切换到新位置生效，安装脚本会以非 0 退出并给出旧路径和手动删除命令（`chmod -R u+w ... && rm -rf ...`）。
- 迁完之后再次运行安装脚本不会再出现迁移提示。

## 交办人原话库、首次预建与放行码

`git` 和 `gh` 两个替身共用同一套本地哈希原话库（照决定第 70 条）：只存原话切片的加盐哈希与布隆过滤器，不存明文原话，也不起常驻进程，每次推送或外发按对话文件偏移增量更新。每次先核对已读过的整段有没有被改写：没改写就只读末尾新增的部分，改写过就整份重读；没变的文件不读。

- **原话库放在哪**：
  - 默认缓存目录为 `${XDG_CACHE_HOME:-$HOME/.cache}/orca-board/owner-quote/`（目录权限 `0700`，库文件与本机放行码盐文件权限 `0600`）。
  - 默认扫描的对话根目录按规范路径去重，同时包括：`$HOME/.claude`、`CLAUDE_CONFIG_DIR`（设置且规范路径不同时）、`$HOME/.gemini/antigravity-cli`、`$AGY_SWAP_GEMINI_DIR/antigravity-cli`（设置了 `AGY_SWAP_GEMINI_DIR` 且该目录存在时，开头 `~` 按 `$HOME` 展开），以及各 `agy-swap` 数据目录下已存在的 `sessions/*/antigravity-cli`（数据目录依次取设置了的 `AGY_SWAP_HOME`（开头 `~` 按 `$HOME` 展开）、macOS 上的 `$HOME/Library/Application Support/agy-swap`，以及 `$XDG_DATA_HOME/agy-swap`（`XDG_DATA_HOME` 未设或非绝对路径时为 `$HOME/.local/share/agy-swap`））。
- **跳过 hc 外壳、角色对话、14 天窗口与本机排除清单**：
  - **hc 外壳转来的消息**：经 herdr-core（`hc`）转发进对话的交办人消息里，成对的 `<hc …>…</hc>` 外壳整段不收进原话库，外壳之外交办人自己打的字照收；只有开头标记、没有 `</hc>` 的照旧整条收。
  - **产品自己发进对话的话**：派活、转上报、提醒等也带这层外壳，写作 `<hc from="orca-board">…</hc>`，同样不收；交办人在看板上打的字不带外壳，照收。
  - **角色对话记号**：对话中第一条交办人消息去掉开头空白后以 `[orca-board:role]` 开头（后面可跟一个空格和说明），整份对话（含后续追加消息）都会跳过、不进原话库。第一条消息外层若包着 herdr-core 的 `<hc …>` 发信标记，认记号时先去掉开头的这类标记，发信标记不影响认记号。
  - **14 天时间窗口**：替身比对时只查最近 14 天内的消息（按消息自身时间戳，无时间戳时按对话文件修改时间）。**正好 14 天（距今 `<= 14 * 24` 小时）算窗口内**，超过 14 天的消息自动不再参与比对，无需重建缓存。手动执行 `owner-quote update` / `check` 时可传 `--days <正整数>`、`--now <ISO 8601 时间>`、`--exclude-file <路径>`（仅限命令行参数，不提供环境变量覆盖）。
  - **本机排除清单**：默认读 `${XDG_CONFIG_HOME:-$HOME/.config}/orca-board/owner-quote-exclude.txt`（`XDG_CONFIG_HOME` 未设或非绝对路径时退回 `~/.config/orca-board/owner-quote-exclude.txt`）。文件不存在或为空时按空清单处理；只存本机、不进仓库。UTF-8 每行一条，空行和 `#` 开头注释行忽略：
    ```text
    # 跳过指定会话（Claude Code 的 sessionId / .jsonl 文件名，或 agy brain/ 下的对话目录名）
    session <会话号>
    # 跳过工作目录是指定目录或在它下面的对话（仅对 Claude Code 有效；agy 对话记录无工作目录字段）
    cwd <目录>
    ```
    关键字与值之间用空格隔开，值到行尾并去掉两头空白。格式有误（未知关键字、只有关键字没有值）或不可读时按 fail-closed 处理：`owner-quote` 以退出码 `2` 报错（不含路径和条目内容），`git`/`gh` 替身照「查不了就不放行」直接拦下。`cwd` 按目录边界比：`cwd /tmp/a` 只跳过 `/tmp/a` 和它下面的，不跳过 `/tmp/ab`；末尾带不带斜杠一样；`cwd /` 跳过所有记了工作目录的对话。不能写半截目录名当通配。
- **第一次怎么预建**：
  - 首次在一台已有大量历史对话的机器上推送时，若缓存还是空的，会自动冷建原话库（可能耗时数十秒；并发推送会等锁，最多约 60 秒）。建议装完替身后先手动预建一次，之后每次推送只读新写入的部分（被改写过的对话整份重读），热缓存下通常在 1 秒内完成：
    ```bash
    # 在已装好的替身环境里运行（不依赖仓库检出）
    node "${XDG_DATA_HOME:-$HOME/.local/share}/orca-board-shims/current/owner-quote.mjs" update

    # 或在 orca-board 仓库根目录运行
    node tools/guard/owner-quote/owner-quote.ts update
    ```
    只核对开头 4096 字节的旧版检查程序建的库，换成新版后第一次更新会把超过 4096 字节的旧对话各重读一遍，对话很多时要几十秒；之后恢复平常。
- **扣掉推往仓库公开主干上已有的段落（`refs/remotes/<远端名>/main`）**：
  - **扣哪份 `main`**：按本次 `git push` 推往的远端名，取本地记录的该远端主干引用 `refs/remotes/<远端名>/main`，并且要**推送网址当场确认它有这个提交**才扣（单独配了 `pushurl` 时问的是 `pushurl`；不拿其他远端或别的仓库的 `main` 来扣）；本地缓存文件（`${XDG_CACHE_HOME:-$HOME/.cache}/orca-board/owner-quote/public-main.sqlite`）只存加盐哈希、布隆过滤器、整数位置和主干提交号，不存明文和路径（公开文件路径也只存带密钥的哈希）。
  - **什么算原样有**：按原话检查同款切词（汉字逐字、英文数字成词，标点、空白、大小写、Markdown 记号不影响），外发文字里一段连续的词原样连续出现在 `refs/remotes/<远端名>/main` 某个**已跟踪**文本文件里，且该段不少于 `20` 个单位（`prose` 和 `raw` 两趟都照此扣），这一段就不算原话；不足 `20` 个单位的短公开词组**不扣**，避免拆碎放过新原话（整段都是公开文件路径的另有放法，见下面「整段都是公开文件路径的」）。
  - **什么时候不扣**：直接推到网址（没有远端名）、找不到对应远端、没有 `refs/remotes/<远端名>/main` 引用、问不到远端或远端说没有这个提交、句子只在本地未推提交或远端非 `main` 分支里、以及不足 `20` 个单位的短公开词组（整段都是公开文件路径的另有放法，见下面「整段都是公开文件路径的」），一律**不扣**，照原话规则判。手动预查也可执行 `node tools/guard/owner-quote/owner-quote.ts check --repo <仓库目录> [--remote <远端名>]`（默认 `origin`）。
  - **整段都是公开文件路径的，推送时直接放过**（照决定第 168 条，不限 `20` 个单位）：先照原样算撞上哪一段，再看这一段的字是不是每个都落在完整的公开文件路径里；是就放过，不用放行码。不许先把路径挖掉再查。
    - 公开文件路径：推往仓库的主干现在有、或历史上有过的（改了名、删掉的也算），一字不差；以远端当场的回答为准，问不到、历史不全、缓存坏了都照拦。
    - 一段可以连着跨几条路径，路径之间只许隔引号、逗号、空格、换行；隔了别的（反引号、括号、冒号、斜线也算）就整段照拦。只对上路径一截的、主干上没有的，照拦。
    - 放过之前，还要拿外发的原样文字对原话原文按 `20` 个单位看一次，撞上的每一段也都得整段是公开路径。
    - 同一份文字里别处有反引号、代码块或行首 `>` 时，清单照样拦。「一份」指一个提交里一个文件的全部新增行，或一份提交说明。
    - 只管 `git push`。`gh` 发出去的文字和手动预查（`owner-quote check`）不放；所以预查报拦、整段又都是公开文件路径的，推送时可能会放过，以推送那次为准。
    - 密钥、私人词照查，路径里带着也拦。
- **内容重复太多，按拦下**：待查内容和原话撞上的次数太多时（例如同一大段话在对话里贴过、又整份推出去），不再往下查，直接拦下。提示写清是哪一份（文件、提交说明，或 `gh` 的标题、正文），不带原文；拆小再推或再发。
  - 耗时和内存（在开发机和 Mac 上用现造样本量的，原话 2000 条）：

    | 情形 | 耗时 | 进程内存峰值 |
    | --- | --- | --- |
    | 平常大小的推送（十几个提交、约 2000 行新增） | 约 0.5 秒；只算比对本身，加上限之前约 237 ms、之后约 225 ms | 约 0.2 GB，跟加这条上限之前一样 |
    | 极端：重复程度到上限附近 | 比一遍约 3.5 秒；同一份贴着上限又被判成原话时要比好几遍，推一次约 17 秒、`gh` 发一次约 9 秒；几份都这样会累加，慢的机器上更久 | 约 1.1 GB |

  - 这一步没有总时限，算完为止。
- **放行码怎么用（误拦时）**：
  - 谁能用：确认是误拦后，由交办人带着放行码再推，AI 不自己用（[ADR 0024](adr/0024-thin-layer-and-team-on-herdr-core.md)）。
  - 替身因疑似交办人原话拦下时，会打印命中位置（不含原话与对话文件路径）以及一个只认当前内容与显式参数的放行码（不含原话）：
    ```text
    ORCA_BOARD_OWNER_QUOTE_PASS=<放行码>
    ```
  - 确认属误拦后，由交办人保持原命令和待发内容不变，把放行码放进同名环境变量重试：
    ```bash
    ORCA_BOARD_OWNER_QUOTE_PASS=<放行码> git push origin main
    ORCA_BOARD_OWNER_QUOTE_PASS=<放行码> gh pr comment 5 --body-file comment.md
    ```
  - 放行码认的范围：`git` 认本次推送的远端、提交和目标引用（换提交、改提交说明或换目标分支都会失效）；`gh` 认命令参数、实际要发的文字（含 `--body-file`、标准输入、`--fill`、`--recover`）、显式指定的目标（`-R`/`--repo`、`GH_REPO`、`GH_HOST`）以及本地分支/PR 上下文（改 git 远端或 `gh` 默认仓库不会让旧码失效）。
  - 放行码**只跳过交办人原话这一项**；若同一次推送或外发还夹带密钥或本机私人词，带着放行码仍会被照常拦下。

## 安装后自检

```bash
# 确认命中的是替身
command -v git

# 普通 git 命令直接透传给真 git
git --version
git status

# 换掉 HOME 或收窄 PATH 仍可正常执行非推送命令
HOME="$(mktemp -d)" PATH="$HOME/.local/bin" git --version
```

## 已知绕过与边界

替身靠 `PATH` 拦截 `git` 调用，已按共用包 `@orca-board/outbound-args` 统一环境变量白名单、拒绝命令行全局改写项（`-c`、`--config-env`、`--exec-path`、`--git-dir`、`--work-tree`、`--bare`），并按从本机 `git` 帮助机械生成的选项表逐参数 fail-closed 校验（拦截 `!` shell 别名、底层远端写与间接执行子命令、以及 `grep -O`/`--open-files-in-pager`、`fetch`/`pull`/`clone`/`ls-remote` 的 `--upload-pack` 与 `clone -u`/`-c`/`--template`、`archive --exec`、`rebase -x`/`--exec`、`push --receive-pack`/`--exec`、`bisect run`/`view`/`visualize`、`merge-index`、`merge`/`pull`/`rebase` 的 `--strategy`、`-s` 与 `cherry-pick`/`revert` 的 `--strategy` 用了六个自带策略以外的名字、`submodule foreach` 与未知/缩写参数）。以下情况仍超出 `PATH` 替身边界：

- 直接用绝对路径调用真 `git`（例如 `/usr/bin/git push ...`）。
- 仓库 `.git/config` 或 `$HOME/.gitconfig` 中**预先写入**的可执行配置项（如 `core.pager`、`core.sshCommand`、`core.fsmonitor`、`diff.external` 等）在常规本地命令中被真 `git` 读取并拉起子进程（因 Git 会把 `exec-path` 放在子进程 `PATH` 最前面，替身只阻断命令行与环境变量注入，拦不住预先写进 git 配置的可执行项）。
- 不走 `PATH` 里 `git` 的客户端（如直接用 libgit2 或编辑器内置的 git 二进制）。
- 仅在 `git push` 这一次调用期间临时覆盖 `core.hooksPath`，若仓库配置了极少见的 `reference-transaction` 钩子，本次推送更新远端跟踪引用时不会触发它。
