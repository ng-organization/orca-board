import { OWNER_CREDENTIAL_FILE_NAME, getDefaultAppDirSegments } from "./data-locations.ts";

/**
 * 常见的密钥和登录凭证放在哪（#1449）。只写位置，不带哪一家 AI 程序的写法；要挡读文件、判命令的都从这份算。
 * Mac 和 Linux 共用一份，两边的位置都列上。路径一律相对主目录，头尾不带 `/`，比对不分大小写。
 */
type SecretLocation =
  /** 主目录下的这一个文件。 */
  | { readonly kind: "home_file"; readonly path: string }
  /** 主目录下的整个目录。 */
  | { readonly kind: "home_dir"; readonly path: string }
  /** 任何目录里叫这个名字（`exact`）或以它开头（`prefix`）的文件；`except` 按整个文件名比，列的照旧能读。 */
  | {
      readonly kind: "file_name";
      readonly name: string;
      readonly match: "exact" | "prefix";
      readonly except: readonly string[];
    };

export const SECRET_LOCATIONS: readonly SecretLocation[] = [
  // 登录远程机器、签名
  { kind: "home_dir", path: ".ssh" },
  { kind: "home_dir", path: ".gnupg" },
  // 云和集群
  { kind: "home_dir", path: ".aws" },
  { kind: "home_dir", path: ".azure" },
  { kind: "home_dir", path: ".okta" },
  { kind: "home_dir", path: ".kube" },
  { kind: "home_dir", path: ".config/gcloud" },
  { kind: "home_file", path: ".vault-token" },
  { kind: "home_file", path: ".terraform.d/credentials.tfrc.json" },
  // 代码托管和包仓库
  { kind: "home_dir", path: ".config/gh" },
  { kind: "home_file", path: ".git-credentials" },
  { kind: "home_file", path: ".config/git/credentials" },
  { kind: "home_file", path: ".netrc" },
  { kind: "home_file", path: ".npmrc" },
  { kind: "home_file", path: ".pypirc" },
  { kind: "home_file", path: ".cargo/credentials.toml" },
  { kind: "home_file", path: ".cargo/credentials" },
  { kind: "home_file", path: ".docker/config.json" },
  { kind: "home_file", path: ".config/containers/auth.json" },
  // AI 程序的登录。Claude 的配置目录会换地方，所以按文件名算；主设置会自动备份成 `.claude.json.backup.<时间>`
  { kind: "file_name", name: ".credentials.json", match: "exact", except: [] },
  { kind: "file_name", name: ".credentials.json.", match: "prefix", except: [] },
  { kind: "file_name", name: ".claude.json", match: "exact", except: [] },
  { kind: "file_name", name: ".claude.json.", match: "prefix", except: [] },
  { kind: "home_file", path: ".gemini/oauth_creds.json" },
  { kind: "home_file", path: ".gemini/jetski-standalone-oauth-token" },
  { kind: "file_name", name: "antigravity-oauth-token", match: "exact", except: [] },
  { kind: "file_name", name: ".antigravity-oauth-token.", match: "prefix", except: [] },
  { kind: "file_name", name: "antigravity-oauth-token.tmp-", match: "prefix", except: [] },
  { kind: "file_name", name: "antigravity-oauth-token-unified", match: "exact", except: [] },
  { kind: "file_name", name: "antigravity-oauth-token-unified.tmp-", match: "prefix", except: [] },
  { kind: "home_file", path: ".codex/auth.json" },
  // 账号备份：Mac 一处；Linux 在 `.local/share/claude-swap`，同级的 `sessions` 是角色要读的配置目录，不能整个关
  { kind: "home_dir", path: ".claude-swap-backup" },
  { kind: "home_dir", path: ".local/share/claude-swap/credentials" },
  { kind: "home_dir", path: ".local/share/claude-swap/configs" },
  // agy-swap 存账号令牌的目录：先 Mac，后 Linux；同级的 `sessions`、`homes` 不关，用 `AGY_SWAP_HOME` 换过地方的认不到
  { kind: "home_dir", path: "Library/Application Support/agy-swap/credentials" },
  { kind: "home_dir", path: ".local/share/agy-swap/credentials" },
  // 本产品的设置、角色和钩子的登录文件。设置目录能用环境变量换地方，所以主凭证另按文件名算
  { kind: "home_dir", path: getDefaultAppDirSegments("config").join("/") },
  { kind: "file_name", name: OWNER_CREDENTIAL_FILE_NAME, match: "exact", except: [] },
  { kind: "file_name", name: "role-credential.json", match: "exact", except: [] },
  { kind: "file_name", name: "hook-credential.json", match: "exact", except: [] },
  // 浏览器资料和钥匙串：先 Mac，后 Linux
  { kind: "home_dir", path: "Library/Application Support/Google/Chrome" },
  { kind: "home_dir", path: "Library/Application Support/Chromium" },
  { kind: "home_dir", path: "Library/Application Support/Firefox" },
  { kind: "home_dir", path: "Library/Keychains" },
  { kind: "home_dir", path: ".config/google-chrome" },
  { kind: "home_dir", path: ".config/chromium" },
  { kind: "home_dir", path: ".mozilla" },
  { kind: "home_dir", path: ".config/mozilla" },
  { kind: "home_dir", path: "snap/firefox" },
  { kind: "home_dir", path: "snap/chromium" },
  { kind: "home_dir", path: ".local/share/keyrings" },
  // 项目里的环境变量文件，自己仓库里的也算；以 .env 开头的都算，三个样例照旧能读
  {
    kind: "file_name",
    name: ".env",
    match: "prefix",
    except: [".env.example", ".env.sample", ".env.template"],
  },
];
