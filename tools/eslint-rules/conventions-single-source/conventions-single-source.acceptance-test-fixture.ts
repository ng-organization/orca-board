// #194 验收预写的共用夹具：第 1 条的 24 种违规用例，和「哪些规则算这条检查」的认定办法。
// 第 1 条（conventions-single-source.acceptance.integration.test.ts）和第 2 条
// （conventions-single-source.repo-scan.acceptance.e2e.test.ts）共用这一张表、这一种认定，两边认出的是同一组规则。
// 不绑规则名：同一路径下「违规写法」比「对照写法」多报出来的规则，就当作这条检查；
// 照仓库现有 lint 规则测试的做法，用仓库真实的 eslint.config.ts、不带类型信息跑。
import { join } from "node:path";
import type { ESLint, Linter } from "eslint";
import { REPO_ROOT, createSyntaxOnlyRepoEslint, warmRepoEslint } from "../../testing/fixtures/eslint-runner.ts";

export type OwnerPackage = "host-runtime" | "contract" | "leak-scan";

interface ViolationCase {
  readonly name: string;
  readonly path: string;
  readonly violation: string;
  readonly control: string;
  readonly owner: OwnerPackage;
}

const PRELUDE = [
  "declare const env: Readonly<Record<string, string | undefined>>;",
  "declare const home: string;",
  "declare function join(...parts: readonly string[]): string;",
  "declare function readNonEmptyEnv(source: Readonly<Record<string, string | undefined>>, key: string): string | undefined;",
].join("\n");

function sample(expr: string): string {
  return `${PRELUDE}\nexport const value = ${expr};\n`;
}

function c(name: string, path: string, owner: OwnerPackage, violation: string, control: string): ViolationCase {
  return { name, path, owner, violation: sample(violation), control: sample(control) };
}

export const CASES: readonly ViolationCase[] = [
  c("第 1 条：命令工具里读 ORCA_HOME（process.env.ORCA_HOME）", "apps/cli/src/conventions-sample.ts", "host-runtime", "process.env.ORCA_HOME", "process.env.ORCA_OTHER_VALUE"),
  c('第 1 条：命令工具里读 ORCA_HOME（process.env["ORCA_HOME"]）', "apps/cli/src/conventions-sample.ts", "host-runtime", 'process.env["ORCA_HOME"]', 'process.env["ORCA_OTHER_VALUE"]'),
  c('第 1 条：命令工具里读 ORCA_HOME（readNonEmptyEnv(env, "ORCA_HOME")，同 service-command.ts 现有写法）', "apps/cli/src/conventions-sample.ts", "host-runtime", 'readNonEmptyEnv(env, "ORCA_HOME")', 'readNonEmptyEnv(env, "ORCA_OTHER_VALUE")'),
  c('第 1 条：后台里写 "config.toml"', "apps/server/src/conventions-sample.ts", "host-runtime", '"config.toml"', '"settings.toml"'),
  c("第 1 条：tools 里写 47821", "tools/conventions-sample.ts", "host-runtime", "47821", "47822"),
  c('第 1 条：看板里写 "/api"', "apps/board/src/conventions-sample.ts", "contract", '"/api"', '"/apx"'),
  c("第 1 条：字符串里写 $HOME/.config/orca-board", "apps/cli/src/conventions-sample.ts", "host-runtime", `'mkdir -p "$HOME/.config/orca-board"'`, `'mkdir -p "$HOME/.config/other-app"'`),
  c('第 1 条：leak-scan 里读 XDG_STATE_HOME（process.env["XDG_STATE_HOME"]）', "packages/leak-scan/src/conventions-sample.ts", "host-runtime", 'process.env["XDG_STATE_HOME"]', 'process.env["XDG_OTHER_HOME"]'),
  c("第 1 条：leak-scan 里读 XDG_STATE_HOME（process.env.XDG_STATE_HOME）", "packages/leak-scan/src/conventions-sample.ts", "host-runtime", "process.env.XDG_STATE_HOME", "process.env.XDG_OTHER_HOME"),
  c('第 1 条：后台里写 "owner-credential.json"', "apps/server/src/conventions-sample.ts", "host-runtime", '"owner-credential.json"', '"owner-settings.json"'),
  c('第 1 条：后台里写 "check-adjustment"', "apps/server/src/conventions-sample.ts", "leak-scan", '"check-adjustment"', '"check-unrelated"'),
  c("第 1 条（环境变量类）：后台里读 ORCA_DATA_DIR", "apps/server/src/conventions-sample.ts", "host-runtime", 'process.env["ORCA_DATA_DIR"]', 'process.env["ORCA_OTHER_DIR"]'),
  c("第 1 条（环境变量类）：tools 里读 ORCA_STATE_DIR", "tools/conventions-sample.ts", "host-runtime", 'process.env["ORCA_STATE_DIR"]', 'process.env["ORCA_OTHER_DIR"]'),
  c("第 1 条（环境变量类）：命令工具里读 ORCA_LOG_DIR", "apps/cli/src/conventions-sample.ts", "host-runtime", 'process.env["ORCA_LOG_DIR"]', 'process.env["ORCA_OTHER_DIR"]'),
  c("第 1 条（环境变量类）：后台里读 ORCA_PORT", "apps/server/src/conventions-sample.ts", "host-runtime", 'process.env["ORCA_PORT"]', 'process.env["ORCA_OTHER_PORT"]'),
  c('第 1 条（环境变量类）：tools 里读 XDG_CONFIG_HOME（env["XDG_CONFIG_HOME"]，同 sign-ops.ts 现有写法）', "tools/release/conventions-sample.ts", "host-runtime", 'env["XDG_CONFIG_HOME"]', 'env["XDG_OTHER_HOME"]'),
  c('第 1 条（环境变量类）：命令工具里读 XDG_DATA_HOME（readNonEmptyEnv，同 practice/paths.ts 现有写法）', "apps/cli/src/practice/conventions-sample.ts", "host-runtime", 'readNonEmptyEnv(env, "XDG_DATA_HOME")', 'readNonEmptyEnv(env, "XDG_OTHER_HOME")'),
  c('第 1 条（文件名类）：后台里写 "gitleaks-private.toml"', "apps/server/src/conventions-sample.ts", "host-runtime", '"gitleaks-private.toml"', '"gitleaks-public.toml"'),
  c("第 1 条（目录类）：后台字符串里写 $HOME/.local/state/orca-board", "apps/server/src/conventions-sample.ts", "host-runtime", `'mkdir -p "$HOME/.local/state/orca-board"'`, `'mkdir -p "$HOME/.local/state/other-app"'`),
  c("第 1 条（目录类）：命令工具模板字符串拼 .local/share/orca-board", "apps/cli/src/conventions-sample.ts", "host-runtime", "`${home}/.local/share/orca-board`", "`${home}/.local/share/other-app`"),
  c('第 1 条（目录类）：leak-scan 里 join(home, ".config", "orca-board")', "packages/leak-scan/src/conventions-sample.ts", "host-runtime", 'join(home, ".config", "orca-board")', 'join(home, ".config", "other-app")'),
  c('第 1 条（目录类）：tools 里 join(home, ".local", "state", "orca-board")', "tools/conventions-sample.ts", "host-runtime", 'join(home, ".local", "state", "orca-board")', 'join(home, ".local", "state", "other-app")'),
  c("第 1 条（端口类）：词典里示例地址写死 127.0.0.1:47821", "packages/i18n/en/conventions-sample.ts", "host-runtime", '"Set ORCA_URL to an address such as http://127.0.0.1:47821."', '"Set ORCA_URL to an address such as http://127.0.0.1:47822."'),
  c('第 1 条（接口前缀类）：后台里写 "/api/events"', "apps/server/src/conventions-sample.ts", "contract", '"/api/events"', '"/apx/events"'),
];

interface CaseOutcome {
  readonly checkMessages: readonly Linter.LintMessage[];
}

export const PROBES: Readonly<Record<OwnerPackage, string>> = {
  "host-runtime": sample('process.env["ORCA_HOME"]'),
  contract: sample('"/api"'),
  "leak-scan": sample('"check-adjustment"'),
};

export const OWNER_DIRS: Readonly<Record<OwnerPackage, string>> = {
  "host-runtime": "packages/host-runtime/",
  contract: "packages/contract/",
  "leak-scan": "packages/leak-scan/",
};

export async function lintAt(eslint: ESLint, code: string, path: string): Promise<readonly Linter.LintMessage[]> {
  const results = await eslint.lintText(code, { filePath: join(REPO_ROOT, path) });
  return results.flatMap((r) => r.messages);
}

const CHECK_ONLY_ESLINT_CACHE = new Map<string, ESLint>();

export function createCheckOnlyEslint(ruleIds: ReadonlySet<string>): ESLint {
  const cacheKey = [...ruleIds].sort().join("\0");
  const cached = CHECK_ONLY_ESLINT_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;
  const eslint = createSyntaxOnlyRepoEslint({ onlyRuleIds: ruleIds });
  CHECK_ONLY_ESLINT_CACHE.set(cacheKey, eslint);
  return eslint;
}

export interface CaseOutcomes {
  readonly outcomes: ReadonlyMap<string, CaseOutcome>;
  readonly checkRuleIds: ReadonlySet<string>;
}

/**
 * 各测试文件都在 beforeAll 里调它；末尾顺带把只跑这条检查的 eslint 热好，
 * 首次配置归一化的耗时就不会落进第一条用例。
 */
export async function collectCaseOutcomes(): Promise<CaseOutcomes> {
  const eslint = createSyntaxOnlyRepoEslint();
  const outcomes = new Map<string, CaseOutcome>();
  const checkRuleIds = new Set<string>();
  for (const item of CASES) {
    const bad = await lintAt(eslint, item.violation, item.path);
    const controlRules = new Set((await lintAt(eslint, item.control, item.path)).map((m) => m.ruleId ?? "fatal"));
    const checkMessages = bad.filter((m) => !controlRules.has(m.ruleId ?? "fatal"));
    checkMessages.forEach((m) => checkRuleIds.add(m.ruleId ?? "fatal"));
    outcomes.set(item.name, { checkMessages });
  }
  await warmRepoEslint(createCheckOnlyEslint(checkRuleIds));
  return { outcomes, checkRuleIds };
}
