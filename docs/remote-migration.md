# 仓库迁至 `ng-organization/orca-board` 换远端步骤

仓库已从 `ng-technology-llc/orca-board` 迁移至 `ng-organization/orca-board`。在各台机器完成迁移之前，自带默认配置 `packages/host-runtime/src/config/defaults.toml` 中已通过 `[projects.remote_aliases]` 将旧远端地址映射到新远端地址，因此即使不同机器分批切换，看板里的项目分组（`project.id`）、终端置顶状态和崩溃保留的 AI 记录也会归并到同一个项目下。

## 1. 在每台机器上列出所有仓库与工作目录

在每台使用本仓库的机器（含本机与所有远端机器）上，先找到主仓库目录及其关联的 `worktree`：

```bash
git -C <repo-dir> worktree list
git -C <repo-dir> remote -v
```

> 关联的 `worktree` 与主仓库共享 `.git/config`，因此同一个仓库只需执行一次 `git remote set-url`。若同一台机器上有多个独立 clone 的工作目录（或独立的在用看板目录），需要逐个目录执行。

## 2. 将 `origin` 切到新地址

按你平时使用的协议二选一：

```bash
# SSH
git -C <repo-dir> remote set-url origin git@github.com:ng-organization/orca-board.git

# HTTPS
git -C <repo-dir> remote set-url origin https://github.com/ng-organization/orca-board.git
```

如果是单独检出的在用看板目录，同样对其执行一次 `git remote set-url origin <新地址>`。

## 3. 核对远端地址与连通性

在每个独立 clone 的工作目录执行：

```bash
git -C <repo-dir> remote get-url origin
git -C <repo-dir> remote -v
git -C <repo-dir> ls-remote origin HEAD
```

确认输出指向 `ng-organization/orca-board`，且 `git ls-remote origin HEAD` 正常返回提交哈希。

## 4. 升级与重启在用看板

1. 在运行看板的机器上拉取最新代码并重启看板服务，确保加载包含 `[projects.remote_aliases]` 的新默认配置。
2. 过渡期内若 `origin` 尚未切换，使用 `gh` 操作工单或 PR 时显式指定新仓库：

   ```bash
   gh issue view 794 -R ng-organization/orca-board
   gh pr create -R ng-organization/orca-board --head <branch>
   ```

3. 切换完成后打开看板核对：旧地址机器、新地址机器上的工作目录和终端应仍归在同一个 `orca-board` 项目分组下，原有置顶终端与崩溃保留 AI 不应裂出第二个项目分组。

## 5. 其他迁移仓库的配置说明

若其他自有仓库也要迁移远端地址，可在交办人配置文件 `~/.config/orca-board/config.toml` 中追加映射（不修改自带 `defaults.toml`）：

```toml
[projects.remote_aliases]
"https://github.com/<old-org>/<old-repo>.git" = "https://github.com/<new-org>/<new-repo>.git"
```

支持 HTTPS、HTTP、SSH、`ssh://`、`git://` 等标准远端写法；配置加载时会校验地址合法性并拒绝任何自环或循环映射。
