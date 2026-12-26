import { expect, it } from "vitest";
import {
  ALLOWED_PULL_REQUEST_TARGET_WORKFLOWS,
  collectPullRequestTargetWorkflows,
  evaluateWorkflowFilePolicies,
  extractWorkflowTriggerEvents,
} from "./policy.ts";

const VALID_PR_POLICY_GUARD_YAML = `name: pr-policy-guard
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited]
permissions:
  contents: read
  issues: read
  pull-requests: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1
        with:
          node-version-file: .node-version
          cache: pnpm
      - name: Install deps
        run: pnpm install --frozen-lockfile --ignore-scripts
      - name: Evaluate via API
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          PR_NUMBER: \${{ github.event.pull_request.number }}
        run: |
          node tools/run-with-ci-env.ts node tools/check-pr-guard.ts evaluate-api \\
            --pr-number "$PR_NUMBER"
`;

it("工作流静态策略守卫：放行登记的只读 pr-policy-guard，拦下未登记 pull_request_target、写权限与缺顶层 permissions", () => {
  expect(
    ALLOWED_PULL_REQUEST_TARGET_WORKFLOWS.has(".github/workflows/pr-policy-guard.yml"),
  ).toBe(true);
  expect(
    evaluateWorkflowFilePolicies({
      path: ".github/workflows/pr-policy-guard.yml",
      content: VALID_PR_POLICY_GUARD_YAML,
    }),
  ).toEqual([]);

  const unregistered = evaluateWorkflowFilePolicies({
    path: ".github/workflows/extra-guard.yml",
    content: VALID_PR_POLICY_GUARD_YAML,
  });
  expect(unregistered.map((v) => v.rule)).toContain(
    "pull-request-target-registration",
  );

  const missingPerm = evaluateWorkflowFilePolicies({
    path: ".github/workflows/ci.yml",
    content: "name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo ok\n",
  });
  expect(missingPerm.map((v) => v.rule)).toContain("explicit-top-level-permissions");
});

it("审计 #1 复现：拦下大写 Actions/checkout 绕过、未钉 SHA、第三方 Action 与 jobs.<id>.uses/secrets", () => {
  const uppercaseCheckout = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - uses: Actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: \${{ github.event.pull_request.head.sha }}
`;
  expect(
    evaluateWorkflowFilePolicies({
      path: ".github/workflows/pr-policy-guard.yml",
      content: uppercaseCheckout,
    }).map((v) => v.rule),
  ).toContain("pull-request-target-no-pr-checkout");

  const thirdPartyAndUnpinned = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: third-party/evil-checkout@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
`;
  const thirdPartyRules = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: thirdPartyAndUnpinned,
  }).map((v) => v.rule);
  expect(
    thirdPartyRules.filter((r) => r === "pull-request-target-disallowed-action"),
  ).toHaveLength(2);

  const reusableJob = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  delegate:
    uses: some-org/some-repo/.github/workflows/ci.yml@main
    secrets: inherit
`;
  const reusableRules = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: reusableJob,
  }).map((v) => v.rule);
  expect(reusableRules).toContain("pull-request-target-disallowed-reusable-workflow");
});

it("审计 #1 复现：拦下 run 中非白名单命令（git fetch/checkout/pull/switch、gh pr checkout）及非 GITHUB_TOKEN 的 secrets.*", () => {
  const runCheckoutBypass = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - run: git fetch origin pull/1/head && git checkout FETCH_HEAD
      - run: gh pr checkout 1
      - run: git -C repo pull origin main
      - run: git switch -c pr-branch
`;
  const checkoutRules = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: runCheckoutBypass,
  }).map((v) => v.rule);
  expect(
    checkoutRules.filter((r) => r === "pull-request-target-disallowed-run-command"),
  ).toHaveLength(4);

  const secretEscalation = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - env:
          ADMIN: \${{ secrets.ADMIN_PAT }}
          ALT: \${{ secrets['DEPLOY_KEY'] }}
          ALL: \${{ toJSON(secrets) }}
        run: pnpm install --frozen-lockfile --ignore-scripts
`;
  const secretRules = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: secretEscalation,
  }).map((v) => v.rule);
  expect(
    secretRules.filter((r) => r === "pull-request-target-disallowed-secret"),
  ).toHaveLength(3);
});

it("二次审计复现：拦下单引号内 '}}' 截断绕过 secrets、git clone/引号子命令、自定义 shell 与非白名单 Action with", () => {
  const combinedBypass = `name: guard
on:
  pull_request_target:
    types: [opened]
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115
        with:
          run_install: true
      - shell: bash
        env:
          ADMIN_TOKEN: \${{ '}}' != '' && secrets.ADMIN_PAT || '' }}
          LITERAL_SAFE: \${{ 'secrets.ADMIN_PAT' }}
        run: |
          git clone https://github.com/ng-technology-llc/orca-board.git pr-src
          git -C pr-src "fetch" origin pull/\${{ github.event.pull_request.number }}/head
          git -C pr-src "checkout" FETCH_HEAD
          bash pr-src/run-untrusted.sh
`;
  const violations = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: combinedBypass,
  });
  const rules = violations.map((v) => v.rule);
  const secretViolations = violations.filter(
    (v) => v.rule === "pull-request-target-disallowed-secret",
  );
  expect(secretViolations).toHaveLength(1);
  expect(secretViolations[0]?.message).toContain("ADMIN_TOKEN");
  expect(secretViolations[0]?.message).toContain("ADMIN_PAT");
  expect(rules).toContain("pull-request-target-disallowed-shell");
  expect(
    rules.filter((r) => r === "pull-request-target-disallowed-action-with"),
  ).toHaveLength(2);
  expect(
    rules.filter((r) => r === "pull-request-target-disallowed-run-command"),
  ).toHaveLength(4);
});

it("审计 #1 复现：拦下写权限与畸形 jobs/job/step 结构（不再静默跳过）", () => {
  const writePerm = `name: pr-policy-guard
on: [pull_request_target]
permissions:
  contents: read
  pull-requests: write
jobs:
  guard:
    permissions:
      issues: write
    runs-on: ubuntu-24.04
    steps:
      - run: echo hi
`;
  const writeRules = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: writePerm,
  }).map((v) => v.rule);
  expect(
    writeRules.filter((r) => r === "pull-request-target-readonly-permissions"),
  ).toHaveLength(2);

  const malformed = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  guard:
    steps:
      - "not-an-object"
`;
  const malformedRules = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: malformed,
  }).map((v) => v.rule);
  expect(malformedRules).toContain("workflow-structure");
});

it("触发器提取兼容字符串、数组与映射三种写法，并能识别所有 pull_request_target 工作流", () => {
  expect(extractWorkflowTriggerEvents({ on: "push" })).toEqual(["push"]);
  expect(extractWorkflowTriggerEvents({ on: ["pull_request_target", "push"] })).toEqual([
    "pull_request_target",
    "push",
  ]);
  expect(
    collectPullRequestTargetWorkflows([
      {
        path: ".github/workflows/ci.yml",
        content: "name: ci\non:\n  push:\n  pull_request:\n",
      },
      {
        path: ".github/workflows/pr-policy-guard.yml",
        content: VALID_PR_POLICY_GUARD_YAML,
      },
    ]),
  ).toEqual([".github/workflows/pr-policy-guard.yml"]);
});

it("所有工作流引用外部动作时必须钉死 40 位提交哈希，禁止标签或分支引用", () => {
  const unpinnedYaml = `name: release
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: ./local-action
      - uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8
`;
  const violations = evaluateWorkflowFilePolicies({
    path: ".github/workflows/release.yml",
    content: unpinnedYaml,
  });
  expect(violations.map((v) => v.rule)).toEqual(["action-must-pin-commit-sha"]);
  expect(violations[0]?.message).toContain("actions/checkout@v7");
});

it("表达式扫描正确处理单引号转义、GITHUB_TOKEN 白名单边界与属性名 secrets", () => {
  const escapedQuoteBypass = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - env:
          ADMIN_TOKEN: \${{ 'it''s }}' != '' && secrets.ADMIN_PAT || '' }}
          PREFIX_TOKEN: \${{ secrets.GITHUB_TOKEN_EXTRA }}
        run: pnpm install --frozen-lockfile --ignore-scripts
`;
  const blocked = evaluateWorkflowFilePolicies({
    path: ".github/workflows/pr-policy-guard.yml",
    content: escapedQuoteBypass,
  }).filter((v) => v.rule === "pull-request-target-disallowed-secret");
  expect(blocked).toHaveLength(2);
  expect(blocked[0]?.message).toContain("ADMIN_PAT");
  expect(blocked[1]?.message).toContain("GITHUB_TOKEN_EXTRA");

  const allowedVariants = `name: pr-policy-guard
on: pull_request_target
permissions:
  contents: read
jobs:
  guard:
    runs-on: ubuntu-24.04
    steps:
      - env:
          BRACKET_TOKEN: \${{ secrets['GITHUB_TOKEN'] }}
          NESTED_PROP: \${{ github.event.secrets }}
        run: pnpm install --frozen-lockfile --ignore-scripts
`;
  expect(
    evaluateWorkflowFilePolicies({
      path: ".github/workflows/pr-policy-guard.yml",
      content: allowedVariants,
    }),
  ).toEqual([]);
});
