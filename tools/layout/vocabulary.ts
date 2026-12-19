export interface FeatureTerm {
  readonly name: string;
  readonly glossaryTerm: string | null;
  readonly description: string;
}

export interface VocabularyEntry {
  readonly name: string;
  readonly description: string;
}

export interface SingleFeaturePackageEntry {
  readonly packagePath: string;
  readonly reason: string;
}

interface LayerEntryRegistration {
  readonly file: string;
  readonly usedBy: string;
}

/**
 * 功能词表（ADR 0012「程序内部」）：程序与包的 src/ 下（后台在 api/、service/ 下）
 * 第一层功能文件夹名必须出自本表；每个词注明对应 GLOSSARY.md 的中文正式词（无则 null）。
 */
export const FEATURE_VOCABULARY: readonly FeatureTerm[] = [
  { name: "agents", glossaryTerm: null, description: "AI 实例清单、运行状态与动作控制" },
  { name: "api-definition", glossaryTerm: null, description: "跨端接口清单、契约定义与错误码；命令工具里：按接口定义生成命令行参数" },
  { name: "config", glossaryTerm: null, description: "共享配置文件合并与端口解析" },
  { name: "conversation", glossaryTerm: "对话", description: "交办人与 AI 之间的对话流与展示" },
  { name: "credentials", glossaryTerm: null, description: "本机凭证文件格式与读写校验" },
  { name: "env", glossaryTerm: null, description: "子进程环境变量过滤与清理" },
  { name: "files", glossaryTerm: null, description: "本机文件哈希与本机文件读写操作" },
  { name: "gh", glossaryTerm: null, description: "GitHub CLI 命令参数解析与外发策略校验" },
  { name: "git", glossaryTerm: null, description: "Git 命令参数校验、只读命令执行与变更范围提取" },
  { name: "leak-guard", glossaryTerm: "防泄露", description: "防泄露扫描、载荷构造与受保护路径判定" },
  { name: "pairing", glossaryTerm: null, description: "设备配对与接入授权" },
  { name: "paths", glossaryTerm: null, description: "本机数据、状态、配置与日志路径约定" },
  { name: "practice", glossaryTerm: "练习项目", description: "验收专用练习项目与演练驱动" },
  { name: "questions", glossaryTerm: "问题", description: "AI 向交办人提出的问题与审批" },
  { name: "quota", glossaryTerm: null, description: "各 AI 程序用量额度读取与看板展示" },
  { name: "release", glossaryTerm: null, description: "发版打包、签名与升级校验" },
  { name: "system-service", glossaryTerm: null, description: "本机后台守护服务的安装与管理" },
  { name: "tar", glossaryTerm: null, description: "本机 tar 归档打包与安全解包读写" },
  { name: "terminals", glossaryTerm: "终端", description: "herdr-core 托管的终端与屏幕视图" },
  { name: "work-groups", glossaryTerm: "工作组", description: "工作组编排、名额排队、跨设备派活与上报对账" },
];

/**
 * 外部系统词表：后台外部适配层（apps/server/src/adapters/）下第一层目录名必须出自本表。
 */
export const EXTERNAL_SYSTEM_VOCABULARY: readonly VocabularyEntry[] = [
  { name: "agy", description: "Antigravity CLI 与本地集成" },
  { name: "claude", description: "Claude Code CLI 与权限钩子" },
  { name: "git", description: "Git 命令、仓库操作与推送钩子" },
  { name: "github", description: "GitHub CLI 与远端 API 交互" },
  { name: "gitleaks", description: "gitleaks 密钥扫描调用" },
  { name: "herdr", description: "herdr-core 终端会话连接与派发" },
  { name: "launchd", description: "macOS launchd 系统服务管理" },
  { name: "nftables", description: "Linux nftables 网络隔离规则" },
  { name: "sqlite", description: "SQLite 持久化存储与迁移" },
  { name: "systemd", description: "Linux systemd 系统服务管理" },
  { name: "tailscale", description: "Tailscale 远程访问配置与检查" },
];

/**
 * 检查主题词表：tools/ 下第一层目录名必须出自本表。
 */
export const CHECK_TOPIC_VOCABULARY: readonly VocabularyEntry[] = [
  { name: "ci-guards", description: "CI 守卫与受保护文件检查" },
  { name: "docs", description: "文档、ADR 与词汇表检查" },
  { name: "eslint-rules", description: "自定义 ESLint 规则与测试工具" },
  { name: "guard", description: "独立安装的防泄露替身快照与校验" },
  { name: "i18n", description: "中英双语词典一致性检查" },
  { name: "layout", description: "目录结构、词表与命名规范检查" },
  { name: "quality", description: "复杂度、复制粘贴与未用代码检查" },
  { name: "release", description: "发版预检、打包与签名工具" },
  { name: "workflows", description: "GitHub Actions 工作流安全策略检查" },
];

/**
 * 测试工具子目录词表：tools/testing/ 下第一层子目录名必须出自本表。
 */
export const TESTING_SUBDIR_VOCABULARY: readonly VocabularyEntry[] = [
  { name: "apps-tree", description: "看板与命令工具 src/ 根入口清单与目录检查验收测试" },
  { name: "boundary-rules", description: "跨包依赖边界与宿主运行时能力边界验收测试" },
  { name: "fixtures", description: "跨主题共用的测试夹具、运行器与规则测试辅助" },
  { name: "headless-browser", description: "无头浏览器固定版本安装脚本与校验测试" },
  { name: "real-verify", description: "隔离真机验证入口（verify:real）、计划与验收测试" },
  { name: "runner-isolation", description: "Vitest 测试运行器统一隔离配置、守卫与验收测试" },
  { name: "tools-tree", description: "tools/ 目录结构、根入口名、工具路径与布局检查验收测试" },
];

/**
 * 禁止按技术分类命名的文件夹（ADR 0012）。
 */
export const DISALLOWED_TECH_DIRS: ReadonlySet<string> = new Set([
  "components",
  "handlers",
  "helpers",
  "hooks",
  "lib",
  "stores",
  "types",
  "utils",
]);

/**
 * 登记为单功能包的清单：src/ 下允许直接放模块与紧挨被测文件的测试，不强制再拆一层功能目录。
 */
export const SINGLE_FEATURE_PACKAGES: readonly SingleFeaturePackageEntry[] = [
  {
    packagePath: "packages/charters",
    reason: "只有 3–5 个源文件、整个包就是一个功能",
  },
  {
    packagePath: "packages/i18n",
    reason: "只有 3–5 个源文件、整个包就是一个功能",
  },
];

/**
 * 有子文件夹的那一层允许保留的入口文件清单（逐个注明直接调用方）。
 * 各共用包 src/ 根固定只允许 index.ts；应用 src/ 根与 tools 随各块打开逐步定死。
 */
export const LAYER_ENTRY_FILES: Readonly<Record<string, readonly LayerEntryRegistration[]>> = {
  "apps/board/src": [
    { file: "index.ts", usedBy: 'apps/board/package.json exports["."] 与 apps/board/index.html' },
    { file: "mount.tsx", usedBy: "apps/board/src/index.ts" },
    { file: "styles.css", usedBy: "apps/board/index.html" },
    { file: "BoardApp.tsx", usedBy: "apps/board/src/mount.tsx 与 apps/board/src/index.ts" },
    { file: "BoardMainView.tsx", usedBy: "apps/board/src/BoardApp.tsx" },
    { file: "use-board-session.ts", usedBy: "apps/board/src/BoardApp.tsx" },
    { file: "use-board-effects.ts", usedBy: "apps/board/src/BoardApp.tsx" },
  ],
  "apps/board/src/shared": [
    { file: "tokens.css", usedBy: "apps/board/src/styles.css、tools/quality/style-tokens-css.ts 与看板样式取值表测试" },
  ],
  "apps/cli/src": [
    { file: "index.ts", usedBy: 'apps/cli/package.json exports["."]' },
    { file: "bin.ts", usedBy: "apps/cli/package.json bin 与 tools/release/packaging/staging.ts" },
    { file: "practice-bin.ts", usedBy: "apps/cli/package.json bin（orca-practice）" },
    { file: "runner.ts", usedBy: "apps/cli/src/bin.ts 与 apps/cli/src/index.ts" },
    { file: "runtime-deps.ts", usedBy: "apps/cli/src/runner.ts" },
    { file: "builtin-handlers.ts", usedBy: "apps/cli/src/runner.ts" },
  ],
  "apps/server/src": [
    { file: "index.ts", usedBy: 'apps/server/package.json exports["."]' },
  ],
  tools: [
    { file: "check-pr-guard.ts", usedBy: ".github/workflows/ci.yml 与 .github/workflows/pr-policy-guard.yml（受 pull_request_target 安全检查钉住）" },
    { file: "run-with-ci-env.ts", usedBy: "package.json 脚本与 .github/workflows/*.yml（受 pull_request_target 安全检查钉住）" },
    { file: "check-git-push.ts", usedBy: "本机 git 替身快照与 tools/git-push-shim.sh" },
    { file: "git-push-shim.sh", usedBy: "本机 git 替身入口（与 check-git-push.ts 同目录互认）" },
    { file: "guard-shared.ts", usedBy: ".githooks/pre-commit、.githooks/pre-push 与 .github/workflows/secrets.yml" },
    { file: "check-outbound-github.ts", usedBy: "本机 gh 替身快照" },
    { file: "install-shims.ts", usedBy: "本机防泄露替身安装入口（docs/push-guard.md 与 docs/outbound-guard.md）" },
    { file: "install-gitleaks.sh", usedBy: "CI、AGENTS.md 与本机安装说明" },
    { file: "install-actionlint.sh", usedBy: "CI、README 与工人开工初始化" },
  ],
  "tools/eslint-rules": [
    { file: "index.ts", usedBy: "eslint.config.ts（拼装本地 ESLint 插件）" },
  ],
  "tools/quality": [
    { file: "check-openapi.integration.test.ts", usedBy: "check-openapi.ts 集成测试（#845 前既有平铺文件）" },
    { file: "check-openapi.test.ts", usedBy: "check-openapi.ts 单元测试（#845 前既有平铺文件）" },
    { file: "check-openapi.ts", usedBy: "package.json generate:openapi 与 check:openapi" },
    { file: "check-outbound-tables.test.ts", usedBy: "check-outbound-tables.ts 单元测试（#845 前既有平铺文件）" },
    { file: "check-outbound-tables.ts", usedBy: "packages/outbound-args 生成表核对脚本" },
    { file: "check-shared.ts", usedBy: "tools/ 下多个检查脚本共用基础函数" },
    { file: "check-stopgap.test.ts", usedBy: "check-stopgap.ts 单元测试（#845 前既有平铺文件）" },
    { file: "check-stopgap.ts", usedBy: "package.json check:stopgap" },
    { file: "check-style-tokens.test.ts", usedBy: "check-style-tokens.ts 单元测试（#845 前既有平铺文件）" },
    { file: "check-style-tokens.ts", usedBy: "package.json check:style-tokens" },
    { file: "jscpd.json", usedBy: "package.json check:dup" },
    { file: "knip.json", usedBy: "package.json check:unused" },
    { file: "outbound-gh-tables.ts", usedBy: "check-outbound-tables.ts 与 outbound-gh-tables.acceptance.test.ts" },
    { file: "outbound-tables-config.ts", usedBy: "check-outbound-tables.ts 与 outbound-gh-tables.ts" },
    { file: "quality.deps-scan-scope.acceptance.e2e.test.ts", usedBy: "依赖扫描范围验收测试（#845 前既有平铺文件）" },
    { file: "quality.deps.e2e.test.ts", usedBy: "依赖边界端到端测试（#845 前既有平铺文件）" },
    { file: "quality.deps.integration.test.ts", usedBy: "依赖边界集成测试（#845 前既有平铺文件）" },
    { file: "quality.lint-rules.integration.test.ts", usedBy: "lint 规则集成测试（#845 前既有平铺文件）" },
    { file: "quality.style-tokens.acceptance.integration.test.ts", usedBy: "样式取值检查验收集成测试（#845 前既有平铺文件）" },
    { file: "quality.style-tokens.acceptance.test.ts", usedBy: "样式取值检查验收单元测试（#845 前既有平铺文件）" },
    { file: "quality.tools.integration.test.ts", usedBy: "质量工具集成测试（#845 前既有平铺文件）" },
    { file: "stopgap-github.ts", usedBy: "check-stopgap.ts、check-pr-guard.ts 与 tools/workflows/check-workflows.ts" },
    { file: "style-tokens-css.ts", usedBy: "check-style-tokens.ts 与 style-tokens-ts.ts" },
    { file: "style-tokens-ts.ts", usedBy: "check-style-tokens.ts" },
  ],
  "tools/release": [
    { file: "release-package.ts", usedBy: "package.json release:package 与 .github/workflows/release.yml" },
    { file: "release-preflight.ts", usedBy: "package.json release:preflight 与 .github/workflows/release.yml" },
    { file: "release-sign.ts", usedBy: "package.json release:keygen / release:sign / release:fingerprint" },
  ],
};

/**
 * tools/ 根上除检查主题外的受控入口目录（逐个注明直接调用方）。
 */
const TOOLS_ROOT_ENTRY_DIRS: readonly LayerEntryRegistration[] = [
  {
    file: "git-push-hooks",
    usedBy: "本机 git 替身 pre-push 钩子与 tools/guard/install-shims/shim-installer.ts",
  },
];

export const TOOLS_ROOT_ENTRY_DIR_SET: ReadonlySet<string> = new Set(
  TOOLS_ROOT_ENTRY_DIRS.map((entry) => entry.file),
);

export const FEATURE_NAME_SET: ReadonlySet<string> = new Set(
  FEATURE_VOCABULARY.map((entry) => entry.name),
);

export const EXTERNAL_SYSTEM_NAME_SET: ReadonlySet<string> = new Set(
  EXTERNAL_SYSTEM_VOCABULARY.map((entry) => entry.name),
);

export const CHECK_TOPIC_NAME_SET: ReadonlySet<string> = new Set(
  CHECK_TOPIC_VOCABULARY.map((entry) => entry.name),
);

export const TESTING_SUBDIR_NAME_SET: ReadonlySet<string> = new Set(
  TESTING_SUBDIR_VOCABULARY.map((entry) => entry.name),
);

const SINGLE_FEATURE_PACKAGE_SET: ReadonlySet<string> = new Set(
  SINGLE_FEATURE_PACKAGES.map((entry) => entry.packagePath),
);

export const SERVER_LAYER_DIRS: ReadonlySet<string> = new Set([
  "adapters",
  "api",
  "service",
]);

export const SPECIAL_SUBDIRS: ReadonlySet<string> = new Set([
  "shared",
  "testing",
]);

export function getAllowedEntryFilesForDir(
  block: string,
  dirPath: string,
): ReadonlySet<string> {
  if (block.startsWith("packages/") && dirPath === `${block}/src`) {
    return new Set(["index.ts"]);
  }
  const registered = LAYER_ENTRY_FILES[dirPath];
  if (registered !== undefined) {
    return new Set(registered.map((item) => item.file));
  }
  return new Set();
}

export function isSingleFeaturePackage(block: string): boolean {
  return SINGLE_FEATURE_PACKAGE_SET.has(block);
}
