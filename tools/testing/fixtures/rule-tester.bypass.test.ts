// 共用夹具的三条绕路（#1838 验收打回）：真仓库规则写「没查到来历」、教的写法只藏在注释里、
// 同目录放一个假夹具。另守一句：插件里注册的每条规则都要在扫描结果里。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RuleTester } from "@typescript-eslint/rule-tester";
import { AST_NODE_TYPES } from "@typescript-eslint/utils";
import { afterEach, expect, it } from "vitest";
import { createOrcaRule } from "../../eslint-rules/core/rule-creator.ts";
import { orcaPlugin } from "../../eslint-rules/index.ts";
import { noTestRetryRule } from "../../eslint-rules/test-rules/no-test-retry.ts";
import { checkOrcaRuleTests, runOrcaRuleTest } from "./rule-tester.ts";

const fixtureDirs = new Set<string>();

afterEach(() => {
  for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true });
  fixtureDirs.clear();
});

/** 把 RuleTester 的框架钩子临时换成立即执行，好在单条 it 里看夹具放过还是抛错。 */
function withSyncHooks(action: () => void): void {
  const previous = { describe: RuleTester.describe, it: RuleTester.it, afterAll: RuleTester.afterAll };
  RuleTester.describe = (title, callback) => {
    if (title.length >= 0) callback();
  };
  RuleTester.it = (title, callback) => {
    if (title.length >= 0) callback();
  };
  RuleTester.afterAll = (callback) => {
    callback();
  };
  try {
    action();
  } finally {
    Object.assign(RuleTester, previous);
  }
}

const selfBlockingRule = createOrcaRule<[], "noRawRun">({
  name: "no-comment-hidden-run",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: { description: "把自己教的写法也拦下的坏规则" },
    schema: [],
    messages: { noRawRun: "禁止调 rawRun()。请改用 safeRun()。" },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type === AST_NODE_TYPES.Identifier && ["rawRun", "safeRun"].includes(callee.name)) {
          context.report({ node, messageId: "noRawRun" });
        }
      },
    };
  },
});

it("真仓库里注册的规则不能写「没查到来历」：每条都查得到单号，新加的更要写", () => {
  expect(() => {
    withSyncHooks(() => {
      runOrcaRuleTest({
        ruleName: "no-test-retry",
        rule: noTestRetryRule,
        origin: "没查到来历",
        taught: { noTestRetry: [{ inMessage: "retry 必须为 0", inValid: "{ retry: 0 }" }] },
        valid: ['it("x", { retry: 0 }, () => {});'],
        invalid: [{ code: 'it("x", { retry: 1 }, () => {});', errors: [{ messageId: "noTestRetry" }] }],
      });
    });
  }).toThrow();
});

it.each([
  { where: "整行注释", code: "// safeRun();\nexport const x = 1;" },
  { where: "块注释", code: "/* safeRun(); */\nexport const x = 1;" },
  { where: "行尾注释", code: "export const x = 1; // safeRun()" },
])("教的写法只藏在 $where 里不算数：规则自己拦着它，夹具也得红", ({ code }) => {
  expect(() => {
    withSyncHooks(() => {
      runOrcaRuleTest({
        ruleName: "no-comment-hidden-run",
        rule: selfBlockingRule,
        origin: "#1838",
        taught: { noRawRun: [{ inMessage: "safeRun()", inValid: "safeRun(" }] },
        valid: [code],
        invalid: [{ code: "rawRun();", errors: [{ messageId: "noRawRun" }] }],
      });
    });
  }).toThrow();
});

it("同目录放一个假的 rule-tester.ts 不算走了共用夹具", () => {
  const base = mkdtempSync(join(tmpdir(), "rule-fixture-bypass-"));
  fixtureDirs.add(base);
  const rulesDir = join(base, "eslint-rules");
  const files = {
    "a/no-x.ts": 'export const r = createOrcaRule({ name: "no-x" });\n',
    "a/rule-tester.ts": "export function runOrcaRuleTest(spec: unknown): void { void spec; }\n",
    "a/no-x.test.ts": 'import { runOrcaRuleTest } from "./rule-tester.ts";\nrunOrcaRuleTest({ ruleName: "no-x" });\n',
  };
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(rulesDir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
  expect(checkOrcaRuleTests(rulesDir).unmanagedRules).toEqual(["no-x"]);
});

it("插件里注册的每条规则都在扫描结果里（用展开或别的写法塞进来的也逃不掉）", () => {
  const rules: unknown = Reflect.get(orcaPlugin, "rules");
  const registered = Object.keys(typeof rules === "object" && rules !== null ? rules : {});
  expect(registered.length).toBeGreaterThan(0);
  expect(checkOrcaRuleTests().discoveredRules).toEqual(expect.arrayContaining(registered));
});
