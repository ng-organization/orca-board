import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import {
  REPO_ROOT,
  cruiseTempWorkspace,
  initBaseCruiseOptions,
  typecheckVirtualFiles,
} from "../../testing/fixtures/check-deps-fixture.ts";

beforeAll(async () => {
  await initBaseCruiseOptions();
});

it("正例：apps 只通过包名引 packages，tools 通过包名引 packages，后台分层只向下引用", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/contract/src/index.ts": 'export const VERSION = "1";\n',
    "packages/i18n/src/index.ts": 'export const LABEL = "ok";\n',
    "apps/server/src/adapters/store.ts":
      'import { VERSION } from "@orca-board/contract";\nexport function readVersion(): string { return VERSION; }\n',
    "apps/server/src/service/status.ts":
      'import { readVersion } from "../adapters/store.ts";\nexport function getStatus(): string { return readVersion(); }\n',
    "apps/server/src/api/routes.ts":
      'import { getStatus } from "../service/status.ts";\nexport function handleStatus(): string { return getStatus(); }\n',
    "apps/server/src/api/routes.test.ts":
      'import { readVersion } from "../adapters/store.ts";\nimport { handleStatus } from "./routes.ts";\nexport const tested = handleStatus() + readVersion();\n',
    "apps/server/src/index.ts":
      'import { handleStatus } from "./api/routes.ts";\nimport { getStatus } from "./service/status.ts";\nimport { readVersion } from "./adapters/store.ts";\nexport const boot = [handleStatus(), getStatus(), readVersion()];\n',
    "apps/board/src/index.ts":
      'import { VERSION } from "@orca-board/contract";\nimport { LABEL } from "@orca-board/i18n";\nexport const view = `${VERSION}:${LABEL}`;\n',
    "apps/cli/src/index.ts":
      'import { VERSION } from "@orca-board/contract";\nexport const cliVersion = VERSION;\n',
    "tools/sample.ts":
      'import { VERSION } from "@orca-board/contract";\nexport const checked = VERSION;\n',
  });
  expect(outcome.exitCode).toBe(0);
  expect(outcome.result.summary.violations).toEqual([]);
});

it("反例：apps 之间互引会被拦，且报错写明怎么改", async () => {
  const outcome = await cruiseTempWorkspace({
    "apps/server/src/index.ts": 'export const serverSecret = "s";\n',
    "apps/board/src/index.ts":
      'import { serverSecret } from "@orca-board/server";\nexport const leak = serverSecret;\n',
    "apps/cli/src/index.ts":
      'import { leak } from "@orca-board/board";\nexport const x = leak;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("no-cross-app-imports");
  expect(outcome.errLongOutput).toContain("packages/");
});

it("反例：用相对路径引到自己包外会被拦（含 apps、packages、tools）", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/contract/src/internal.ts": 'export const secret = "internal";\n',
    "apps/server/src/index.ts":
      'import { secret } from "../../../packages/contract/src/internal.ts";\nexport const a = secret;\n',
    "packages/i18n/src/index.ts":
      'import { secret } from "../../contract/src/internal.ts";\nexport const b = secret;\n',
    "tools/bad.ts":
      'import { secret } from "../packages/contract/src/internal.ts";\nexport const c = secret;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("no-relative-cross-package-import");
  expect(rules).toContain("no-tools-relative-escape");
  expect(outcome.errLongOutput).toContain("@orca-board/contract");
});

it("反例：apps 引 tools、packages 反引 apps/tools、tools 引 apps 都会被拦", async () => {
  const outcome = await cruiseTempWorkspace({
    "tools/helper.ts": "export const helper = 1;\n",
    "apps/server/src/index.ts":
      'import { helper } from "../../../tools/helper.ts";\nexport const a = helper;\n',
    "packages/contract/src/index.ts":
      'import { a } from "@orca-board/server";\nexport const b = a;\n',
    "tools/bad-app-ref.ts":
      'import { a } from "@orca-board/server";\nexport const c = a;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("apps-no-tools-import");
  expect(rules).toContain("packages-no-apps-or-tools-import");
  expect(rules).toContain("tools-no-apps-import");
});

it("反例：绕过 package.json exports 偷引子包内部路径会被 dependency-cruiser 和 tsc 双重拦下", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/contract/src/internal.ts": 'export const secret = "s";\n',
    "apps/server/src/index.ts":
      'import { secret } from "@orca-board/contract/src/internal.ts";\nexport const x = secret;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("no-cross-package-internal-bypass");
  expect(outcome.errLongOutput).toContain("src/index.ts");

  const rootTsconfig = join(REPO_ROOT, "tsconfig.json");
  const badProbePath = join(REPO_ROOT, "apps/server/src/__exports-bad.ts");
  const goodProbePath = join(REPO_ROOT, "apps/server/src/__exports-good.ts");
  const diagsByFile = typecheckVirtualFiles(
    rootTsconfig,
    new Map([
      [
        badProbePath,
        'import { parseJson } from "@orca-board/contract/src/parse-json.ts";\nexport const ref = parseJson;\n',
      ],
      [
        goodProbePath,
        'import { parseJson } from "@orca-board/contract";\nexport const ref = parseJson;\n',
      ],
    ]),
  );
  const badDiags = diagsByFile.get(badProbePath) ?? [];
  expect(badDiags.length).toBeGreaterThan(0);
  expect(badDiags.some((d) => d.code === 2307)).toBe(true);
  expect(diagsByFile.get(goodProbePath) ?? []).toEqual([]);
});

it("反例：循环引用会被拦（包内循环与跨包循环）", async () => {
  const outcome = await cruiseTempWorkspace({
    "apps/server/src/service/a.ts":
      'import { b } from "./b.ts";\nexport const a = b + 1;\n',
    "apps/server/src/service/b.ts":
      'import { a } from "./a.ts";\nexport const b = a + 1;\n',
    "packages/contract/src/index.ts":
      'import { label } from "@orca-board/i18n";\nexport const contractVal = label;\n',
    "packages/i18n/src/index.ts":
      'import { contractVal } from "@orca-board/contract";\nexport const label = contractVal;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const circularViolations = outcome.result.summary.violations.filter(
    (v) => v.rule.name === "no-circular",
  );
  expect(circularViolations.some((v) => v.from.startsWith("apps/server/"))).toBe(true);
  expect(circularViolations.some((v) => v.from.startsWith("packages/"))).toBe(true);
  expect(outcome.errLongOutput).toContain("循环依赖");
});

it("反例：生产代码引用测试文件会被拦", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/contract/src/sample.test.ts": "export const fixture = 1;\n",
    "packages/contract/src/index.ts":
      'import { fixture } from "./sample.test.ts";\nexport const leaked = fixture;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("no-prod-import-test");
  expect(outcome.errLongOutput).toContain("测试文件");
});

it("反例：后台内部分层越界全部被拦（adapters→service、adapters→api、service→api、api→adapters）", async () => {
  const outcome = await cruiseTempWorkspace({
    "apps/server/src/adapters/a.ts":
      'import { s } from "../service/s.ts";\nimport { r } from "../api/r.ts";\nexport const a = s + r;\n',
    "apps/server/src/service/s.ts":
      'import { r } from "../api/r.ts";\nexport const s = r + 1;\n',
    "apps/server/src/api/r.ts":
      'import { a } from "../adapters/a.ts";\nexport const r = a + 1;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("server-adapters-no-upward-import");
  expect(rules).toContain("server-service-no-upward-import");
  expect(rules).toContain("server-api-no-direct-adapters-import");
  expect(outcome.errLongOutput).toContain("外部适配层");
  expect(outcome.errLongOutput).toContain("业务层");
  expect(outcome.errLongOutput).toContain("接口层");
});

it("反例：看板代码引用 Node 内置模块或 Node 全局类型会被 dependency-cruiser 和 tsconfig 双重拦下", async () => {
  const depOutcome = await cruiseTempWorkspace({
    "apps/board/src/index.ts":
      'import { readFile } from "node:fs/promises";\nexport const bad = readFile;\n',
  });
  expect(depOutcome.exitCode).not.toBe(0);
  const rules = depOutcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("board-no-node-core");
  expect(depOutcome.errLongOutput).toContain("apps/server");

  const boardTsconfig = join(REPO_ROOT, "apps/board/tsconfig.json");
  const badBoardFile = join(REPO_ROOT, "apps/board/src/__node-probe.ts");
  const goodBoardFile = join(REPO_ROOT, "apps/board/src/__dom-probe.ts");
  const boardDiags = typecheckVirtualFiles(
    boardTsconfig,
    new Map([
      [
        badBoardFile,
        'import { readFile } from "node:fs";\nexport const a = process.cwd();\nexport const b = Buffer.from("x");\nexport const c = readFile;\n',
      ],
      [
        goodBoardFile,
        "export function getBoardTitle(): string { return document.title + window.location.pathname; }\n",
      ],
    ]),
  );
  expect((boardDiags.get(badBoardFile) ?? []).length).toBeGreaterThanOrEqual(3);
  expect(boardDiags.get(goodBoardFile) ?? []).toEqual([]);
});

it("反例：生产代码引用受控测试辅助文件（*.integration-helper.ts / *-test-fixture.ts）会被 no-prod-import-test 拦下", async () => {
  const outcome = await cruiseTempWorkspace({
    "apps/server/src/db.integration-helper.ts": "export const fakeDb = 1;\n",
    "apps/server/src/sample-test-fixture.ts": "export const fixture = 2;\n",
    "apps/server/src/index.ts":
      'import { fakeDb } from "./db.integration-helper.ts";\nimport { fixture } from "./sample-test-fixture.ts";\nexport const leak = fakeDb + fixture;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("no-prod-import-test");
});

it("反例：packages/leak-scan 引用网络模块（含 /promises 子路径）会被 leak-scan-no-outbound-network 拦下", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/leak-scan/src/index.ts":
      'import { lookup } from "node:dns/promises";\nimport { request } from "node:https";\nexport const send = [request, lookup];\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const violations = outcome.result.summary.violations.filter(
    (v) => v.rule.name === "leak-scan-no-outbound-network",
  );
  expect(violations.length).toBeGreaterThanOrEqual(2);
});

it("反例：packages/outbound-args 引用任何 Node 内置模块（子进程/网络/文件）会被 outbound-args-no-node-io 拦下", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/outbound-args/src/index.ts":
      'import { spawn } from "node:child_process";\nimport { request } from "node:https";\nexport const bad = [spawn, request];\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const violations = outcome.result.summary.violations.filter(
    (v) => v.rule.name === "outbound-args-no-node-io",
  );
  expect(violations.length).toBeGreaterThanOrEqual(2);
});

it("反例：apps/board 引用 @orca-board/host-runtime 会被 board-no-host-runtime 拦下", async () => {
  const outcome = await cruiseTempWorkspace({
    "apps/board/src/index.ts":
      'import * as rt from "@orca-board/host-runtime";\nexport const bad = rt;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const rules = outcome.result.summary.violations.map((v) => v.rule.name);
  expect(rules).toContain("board-no-host-runtime");
});

it("反例：packages/contract 正式代码引用 node:*（含 import type / 动态 import）或 host-runtime 会被拦，测试文件放行", async () => {
  const outcome = await cruiseTempWorkspace({
    "packages/contract/src/bad-static.ts":
      'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n',
    "packages/contract/src/bad-type.ts":
      'import type { Stats } from "node:fs";\nexport type StatType = Stats;\n',
    "packages/contract/src/bad-dynamic.ts":
      'export async function load(): Promise<unknown> { return await import("node:fs"); }\n',
    "packages/contract/src/bad-runtime.ts":
      'import * as rt from "@orca-board/host-runtime";\nexport const leaked = rt;\n',
    "packages/contract/src/allowed.test.ts":
      'import { readFileSync } from "node:fs";\nexport const ok = readFileSync;\n',
  });
  expect(outcome.exitCode).not.toBe(0);
  const violations = outcome.result.summary.violations;
  expect(violations.some((v) => v.from === "packages/contract/src/bad-static.ts" && v.rule.name === "contract-no-node-core")).toBe(true);
  expect(violations.some((v) => v.from === "packages/contract/src/bad-type.ts" && v.rule.name === "contract-no-node-core")).toBe(true);
  expect(violations.some((v) => v.from === "packages/contract/src/bad-dynamic.ts" && v.rule.name === "contract-no-node-core")).toBe(true);
  expect(violations.some((v) => v.from === "packages/contract/src/bad-runtime.ts" && v.rule.name === "contract-no-host-runtime")).toBe(true);
  expect(violations.some((v) => v.from === "packages/contract/src/allowed.test.ts")).toBe(false);
  expect(outcome.errLongOutput).toContain("packages/host-runtime");
});
