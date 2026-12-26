import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ADAPTERS_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = resolve(ADAPTERS_DIR, "..");
const REPO_ROOT = resolve(SERVER_SRC, "../../..");

const TEST_OR_HELPER = /(?:\.test\.tsx?|-test-fixture\.tsx?|\.(?:integration|e2e)-helper\.tsx?)$|(?:^|\/)testing\/.+\.tsx?$/u;
const KEY = "timed_out";
const EXEC_RESULT_KEY = new RegExp(String.raw`(?:^|[^\w.$])["']?${KEY}["']?\s*:`, "mu");

const ALLOWED: ReadonlyMap<string, string> = new Map([
  [
    "apps/server/src/adapters/herdr-exec-test-fixture.ts",
    "the shared fixture itself: the one place a fake exec result is spelled out",
  ],
  [
    "apps/server/src/adapters/herdr-client.integration.test.ts",
    "fake hc server: a standalone node script run as the hc binary, answering machine.exec in herdr-core's wire format; it cannot import TypeScript",
  ],
  [
    "apps/server/src/adapters/herdr-client.exec-bytes.integration.test.ts",
    "fake hc server for criterion 1: a standalone node script that answers machine.exec with base64 exactly like real hc",
  ],
  [
    "apps/server/src/agent-slash-commands-fakes-test-fixture.ts",
    "fake hc server (#449): a standalone node script run as the hc binary, answering machine.exec in herdr-core's wire format; it cannot import TypeScript",
  ],
]);

function testAndHelperFiles(): string[] {
  return readdirSync(SERVER_SRC, { recursive: true, encoding: "utf8" })
    .filter((rel) => !/(?:^|\/)(?:node_modules|dist)(?:\/|$)/u.test(rel))
    .filter((rel) => TEST_OR_HELPER.test(rel))
    .map((rel) => relative(REPO_ROOT, join(SERVER_SRC, rel)))
    .sort();
}

it("criterion 4: hand-written exec results appear only in the shared fixture and the fake hc servers", () => {
  const files = testAndHelperFiles();
  expect(files).toContain("apps/server/src/adapters/herdr-exec-test-fixture.ts");
  expect(files).toContain("apps/server/src/adapters/herdr-client.integration.test.ts");
  expect(EXEC_RESULT_KEY.test(`{ code: 0, ${KEY}: false }`)).toBe(true);
  expect(EXEC_RESULT_KEY.test(`{"code":0,"${KEY}":false}`)).toBe(true);
  expect(EXEC_RESULT_KEY.test(`if (res.${KEY} || res.code !== 0) {`)).toBe(false);

  const offenders = files
    .filter((file) => !ALLOWED.has(file))
    .filter((file) => EXEC_RESULT_KEY.test(readFileSync(join(REPO_ROOT, file), "utf8")));
  expect(offenders).toEqual([]);
});
