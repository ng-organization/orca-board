import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { REPO_ROOT } from "../../testing/fixtures/eslint-runner.ts";
import {
  PROBES,
  collectCaseOutcomes,
  createCheckOnlyEslint,
  lintAt,
} from "./conventions-single-source.acceptance-test-fixture.ts";

const PRIVATE_WORDS_PROBE = 'export const value = "gitleaks-private.toml";\n';

function dirOf(pkg: string, fileName: string): string {
  const hits = readdirSync(join(REPO_ROOT, pkg, "src"), { recursive: true, encoding: "utf8" })
    .filter((rel) => basename(rel) === fileName && !rel.includes("node_modules"));
  const [hit] = hits;
  if (hits.length !== 1 || hit === undefined) throw new Error(`${pkg}/src 里的 ${fileName} 应恰好一份，实际 ${String(hits.length)} 份`);
  return dirname(`${pkg}/src/${hit}`);
}

const CONTRACT_FEATURE_DIR = dirOf("packages/contract", "procedure-validate.ts");
const LEAK_SCAN_FEATURE_DIR = dirOf("packages/leak-scan", "gitleaks-runner.ts");

let checkRuleIds: ReadonlySet<string> = new Set();

beforeAll(async () => {
  ({ checkRuleIds } = await collectCaseOutcomes());
});

interface ProbeCase {
  readonly name: string;
  readonly code: string;
  readonly path: string;
}

const STILL_REPORTED: readonly ProbeCase[] = [
  { name: 'contract 外（后台）写 "/api"', code: PROBES.contract, path: "apps/server/src/conventions-sample.ts" },
  { name: 'contract 外（leak-scan 搬过的功能文件夹）写 "/api"', code: PROBES.contract, path: `${LEAK_SCAN_FEATURE_DIR}/conventions-sample.ts` },
  { name: "leak-scan 外（后台）写检查调整标签", code: PROBES["leak-scan"], path: "apps/server/src/conventions-sample.ts" },
  { name: "leak-scan 外（contract 搬过的功能文件夹）写检查调整标签", code: PROBES["leak-scan"], path: `${CONTRACT_FEATURE_DIR}/conventions-sample.ts` },
  { name: "leak-scan 外（命令工具）写私人词文件名", code: PRIVATE_WORDS_PROBE, path: "apps/cli/src/conventions-sample.ts" },
  { name: "leak-scan 搬过的功能文件夹里写私人词文件名（定它的是 host-runtime）", code: PRIVATE_WORDS_PROBE, path: `${LEAK_SCAN_FEATURE_DIR}/conventions-sample.ts` },
];

const STILL_ALLOWED: readonly ProbeCase[] = [
  { name: 'contract 搬过的功能文件夹里写 "/api"', code: PROBES.contract, path: `${CONTRACT_FEATURE_DIR}/conventions-sample.ts` },
  { name: "leak-scan 搬过的功能文件夹里写检查调整标签", code: PROBES["leak-scan"], path: `${LEAK_SCAN_FEATURE_DIR}/conventions-sample.ts` },
];

for (const item of STILL_REPORTED) {
  it(`第 5 条：「约定只在一处定」照样管得住——${item.name}（${item.path}）照样报`, async () => {
    expect([...checkRuleIds], "仓库 eslint 配置里找不到这条检查").not.toEqual([]);
    const messages = await lintAt(createCheckOnlyEslint(checkRuleIds), item.code, item.path);
    expect(messages, `${item.path} 写死约定没被拦`).not.toEqual([]);
  });
}

for (const item of STILL_ALLOWED) {
  it(`第 5 条：定约定的包搬进功能文件夹后照样是「定它的那一处」——${item.name}（${item.path}）不报`, async () => {
    expect([...checkRuleIds], "仓库 eslint 配置里找不到这条检查").not.toEqual([]);
    const messages = await lintAt(createCheckOnlyEslint(checkRuleIds), item.code, item.path);
    expect(messages.map((m) => `${m.ruleId ?? "fatal"}: ${m.message}`)).toEqual([]);
  });
}
