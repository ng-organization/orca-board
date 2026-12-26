import { join } from "node:path";
import extractDepcruiseOptions from "dependency-cruiser/config-utl/extract-depcruise-options";
import { beforeAll, expect, it } from "vitest";
import { REPO_ROOT, cruiseTempWorkspace, initBaseCruiseOptions } from "../fixtures/check-deps-fixture.ts";

const ruleComments = new Map<string, string>();

beforeAll(async () => {
  await initBaseCruiseOptions();
  const options = await extractDepcruiseOptions(join(REPO_ROOT, ".dependency-cruiser.mjs"));
  for (const rule of options.ruleSet?.forbidden ?? []) {
    if (rule.name !== undefined) ruleComments.set(rule.name, rule.comment ?? "");
  }
});

type Outcome = Awaited<ReturnType<typeof cruiseTempWorkspace>>;

function violationsFrom(outcome: Outcome, file: string) {
  return outcome.result.summary.violations.filter((violation) => violation.from === file);
}

function commentsOf(outcome: Outcome, file: string): string[] {
  return violationsFrom(outcome, file).map((violation) => ruleComments.get(violation.rule.name) ?? "");
}

const CONTRACT_NODE_IMPORTS = {
  static: 'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n',
  typeOnly: 'import type { Stats } from "node:fs";\nexport type FileStats = Stats;\n',
  dynamic: 'export async function loadFs(): Promise<unknown> {\n  return await import("node:fs");\n}\n',
} as const;

async function contractNodeImportReport(source: string) {
  const file = "packages/contract/src/uses-node.ts";
  const outcome = await cruiseTempWorkspace({ [file]: source });
  return {
    failed: outcome.exitCode !== 0,
    reportsNodeFs: violationsFrom(outcome, file).some((violation) => /(?:^|:)fs$/u.test(violation.to)),
    ruleSaysMoveToHostRuntime: commentsOf(outcome, file).some((comment) => comment.includes("packages/host-runtime")),
    reportPrintsHostRuntime: outcome.errLongOutput.includes("packages/host-runtime"),
  };
}

const BLOCKED_NODE_FS = {
  failed: true,
  reportsNodeFs: true,
  ruleSaysMoveToHostRuntime: true,
  reportPrintsHostRuntime: true,
};

it('criterion 5: contract production file with `import ... from "node:fs"` is blocked, telling to move it to packages/host-runtime', async () => {
  expect(await contractNodeImportReport(CONTRACT_NODE_IMPORTS.static)).toEqual(BLOCKED_NODE_FS);
});

it('criterion 5: contract production file with `import type ... from "node:fs"` is blocked, telling to move it to packages/host-runtime', async () => {
  expect(await contractNodeImportReport(CONTRACT_NODE_IMPORTS.typeOnly)).toEqual(BLOCKED_NODE_FS);
});

it('criterion 5: contract production file with `await import("node:fs")` is blocked, telling to move it to packages/host-runtime', async () => {
  expect(await contractNodeImportReport(CONTRACT_NODE_IMPORTS.dynamic)).toEqual(BLOCKED_NODE_FS);
});

it("criterion 5: contract test files may import node:fs (static, type-only and dynamic) without being reported", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/contract/src/uses-node.test.ts": [
      CONTRACT_NODE_IMPORTS.static,
      CONTRACT_NODE_IMPORTS.typeOnly,
      CONTRACT_NODE_IMPORTS.dynamic,
    ].join(""),
  });
  expect(outcome.result.summary.violations).toEqual([]);
  expect(outcome.exitCode).toBe(0);
});

function withoutWhitespace(text: string): string {
  return text.replace(/\s+/gu, "");
}

async function hostRuntimeImportReport(file: string) {
  const outcome = await cruiseTempWorkspace({
    [file]: 'import * as hostRuntime from "@orca-board/host-runtime";\nexport const leaked = hostRuntime;\n',
  });
  const guidance = commentsOf(outcome, file).filter((comment) => comment.includes("host-runtime") && /packages\/[a-z-]+/u.test(comment));
  const printed = withoutWhitespace(outcome.errLongOutput);
  return {
    failed: outcome.exitCode !== 0,
    reportsHostRuntime: violationsFrom(outcome, file).some((violation) => /host-runtime/u.test(violation.to)),
    ruleSaysWhereCodeGoes: guidance.length > 0,
    reportPrintsThatGuidance: guidance.some((comment) => printed.includes(withoutWhitespace(comment))),
  };
}

const BLOCKED_HOST_RUNTIME = {
  failed: true,
  reportsHostRuntime: true,
  ruleSaysWhereCodeGoes: true,
  reportPrintsThatGuidance: true,
};

it("criterion 5: the board importing @orca-board/host-runtime is blocked, and the report says where the code should go instead", async () => {
  expect(await hostRuntimeImportReport("apps/board/src/uses-host-runtime.ts")).toEqual(BLOCKED_HOST_RUNTIME);
});

it("criterion 5: contract importing @orca-board/host-runtime is blocked, and the report says where the code should go instead", async () => {
  expect(await hostRuntimeImportReport("packages/contract/src/uses-host-runtime.ts")).toEqual(BLOCKED_HOST_RUNTIME);
});
