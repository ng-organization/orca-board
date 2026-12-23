# 本机私人词配置

仓库是公开的。gitleaks 自带的规则只认密钥，认不出机器名、家目录路径、个人邮箱、人名这类隐私。这些写在每台机器自己的一份 gitleaks 配置里，**不进仓库**，因为「要拦哪些词」这张单子本身就是隐私。

- 位置：账号配置目录下的 `gitleaks-private.toml`（设了绝对路径的 `XDG_CONFIG_HOME` 时为 `$XDG_CONFIG_HOME/orca-board/gitleaks-private.toml`，未设或为相对路径时为 `~/.config/orca-board/gitleaks-private.toml`；不跟 `ORCA_HOME` 走。要放别处，就设环境变量 `ORCA_BOARD_PRIVATE_GITLEAKS`）。
- 谁用它：`.githooks/pre-commit` 和 `.githooks/pre-push`。找不到这份文件时，两道钩子都拦下，不放行。
- 格式：普通的 gitleaks 配置，只写 `[[rules]]`，不要 `[extend]`。仓库自带的规则由钩子另外跑一遍。

示例（词是假的，照着换成自己的）：

```toml
[[rules]]
id = "private-home-path"
description = "本机家目录路径"
regex = '''/home/someone\b'''

[[rules]]
id = "private-hostnames"
description = "自己的机器名"
regex = '''(?i)\b(my-server|my-laptop)\b'''

[[rules]]
id = "private-personal-email"
description = "个人邮箱"
regex = '''(?i)\b[A-Za-z0-9._%+-]+@(gmail|outlook|hotmail|qq|163|icloud)\.com\b'''
```

改了这份文件以后，用 `gitleaks dir --no-banner --config <账号配置目录>/gitleaks-private.toml .`（默认例如 `~/.config/orca-board/gitleaks-private.toml`，设了绝对路径的 `XDG_CONFIG_HOME` 时为 `$XDG_CONFIG_HOME/orca-board/gitleaks-private.toml`）扫一遍整个仓库，确认现有内容没有命中。

CI 上不跑私人词（单子不能放进公开仓库），所以本机这两道钩子必须开着：`git config core.hooksPath .githooks`。

同一个推送前钩子还会每周盘点一次本机脚本，只提示、不拦推送，配置和用法见 [external-scripts.md](external-scripts.md)。
