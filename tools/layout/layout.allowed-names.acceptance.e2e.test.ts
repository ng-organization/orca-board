import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  cleanupWorkDirs,
  createSmallLayoutRepo,
  openBlocksInTempRepo,
  runSmallChecksInProcess,
  writeFiles,
} from "../testing/fixtures/layout-acceptance.e2e-helper.ts";

const WORK_PREFIX = join(tmpdir(), "orca-acceptance-195-");
const workDirs: string[] = [];

afterEach(async () => {
  await cleanupWorkDirs(workDirs, WORK_PREFIX);
});

function linesMentioning(output: string, needle: string): string[] {
  return output.split("\n").filter((line) => line.includes(needle));
}

const SRC = "packages/host-runtime/src";
const MOD = "export const VALUE = 1;\n";
const TEST = 'import { expect, it } from "vitest";\n\nit("works", () => {\n  expect(1).toBe(1);\n});\n';

const ALLOWED: readonly { readonly name: string; readonly files: Readonly<Record<string, string>> }[] = [
  {
    name: "第 3 条：修 bug 回归检查的 bug-regression.ts 不误拦",
    files: { [`${SRC}/config/bug-regression.ts`]: MOD },
  },
  {
    name: "第 3 条：角色名作名字的 verifier.test.ts（旁边有 verifier.ts）不误拦",
    files: {
      [`${SRC}/config/verifier.ts`]: "export function verify(): boolean {\n  return true;\n}\n",
      [`${SRC}/config/verifier.test.ts`]: 'import { expect, it } from "vitest";\nimport { verify } from "./verifier.ts";\n\nit("verifies", () => {\n  expect(verify()).toBe(true);\n});\n',
    },
  },
  {
    name: "第 3 条：角色名作名字的 audit-log.ts 不误拦",
    files: { [`${SRC}/config/audit-log.ts`]: MOD },
  },
  {
    name: "第 3 条：不带数字的 segment-scanner.ts 不误拦",
    files: { [`${SRC}/config/segment-scanner.ts`]: MOD },
  },
  {
    name: "第 3 条（12-08 组长改）：紧挨 port.ts 的 port.acceptance.test.ts 算测试紧挨被测文件，不误拦",
    files: { [`${SRC}/config/port.acceptance.test.ts`]: TEST },
  },
  {
    name: "第 3 条（12-08 组长改）：紧挨 port.ts 的 port.acceptance.e2e.test.ts 算测试紧挨被测文件，不误拦",
    files: { [`${SRC}/config/port.acceptance.e2e.test.ts`]: TEST },
  },
];

it.each(ALLOWED)("$name", async ({ files }) => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: true });
  workDirs.push(small.work);
  await writeFiles(small.repo, files);
  const result = await runSmallChecksInProcess(small);
  expect(result.failed, result.output).toBe(false);
});

it("第 3 条：看板的 QuestionCard.tsx 和 QuestionCard.empty-state.test.tsx 不误拦（测试里打开看板块）", async () => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: true });
  workDirs.push(small.work);
  await openBlocksInTempRepo(small, ["apps/board"]);
  await writeFiles(small.repo, {
    "apps/board/src/questions/QuestionCard.tsx": 'export function QuestionCard(): string {\n  return "card";\n}\n',
    "apps/board/src/questions/QuestionCard.empty-state.test.tsx":
      'import { expect, it } from "vitest";\nimport { QuestionCard } from "./QuestionCard.tsx";\n\nit("shows the empty state", () => {\n  expect(QuestionCard()).toBe("card");\n});\n',
    "apps/board/src/questions/question-utils.ts": MOD,
  });
  const result = await runSmallChecksInProcess(small);
  expect(result.output, "看板块已打开：同目录的 question-utils.ts 必须被报出，证明看板真的在查").toContain("question-utils");
  expect(linesMentioning(result.output, "QuestionCard")).toEqual([]);
});

it("第 3 条：登记为单功能包的 packages/charters，src/ 下紧挨被测文件的测试不误拦（测试里打开 charters 块）", async () => {
  const small = await createSmallLayoutRepo({ prefix: WORK_PREFIX, includeHostRuntime: true });
  workDirs.push(small.work);
  await openBlocksInTempRepo(small, ["packages/charters"]);
  await writeFiles(small.repo, {
    "packages/charters/src/charter-text.ts": 'export function charterText(): string {\n  return "text";\n}\n',
    "packages/charters/src/charter-text.test.ts":
      'import { expect, it } from "vitest";\nimport { charterText } from "./charter-text.ts";\n\nit("renders", () => {\n  expect(charterText()).toBe("text");\n});\n',
    "packages/charters/src/charter-utils.ts": MOD,
  });
  const result = await runSmallChecksInProcess(small);
  expect(result.output, "charters 块已打开：同目录的 charter-utils.ts 必须被报出，证明 charters 真的在查").toContain("charter-utils");
  expect(linesMentioning(result.output, "charter-text")).toEqual([]);
});
