// #1719：固定等待规则只对假 herdr-core 发心跳的那一个文件放行，同目录别的文件照样拦。
import { beforeAll, expect, it } from "vitest";
import {
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../../testing/fixtures/eslint-runner.ts";

const RULE = "orca/no-fixed-sleep-in-test";
const HEARTBEAT_PATH = "apps/server/src/testing/fake-herdr-heartbeat.ts";
const PERIODIC = "export const start = (beat: () => void): NodeJS.Timeout => setInterval(beat, 15_000);\n";
const syntaxEslint = createSyntaxOnlyRepoEslint();

beforeAll(async () => {
  await warmRepoEslint(syntaxEslint);
});

it("发心跳的那个文件里定时发送放行", async () => {
  expect(await lintRepoSnippetSyntaxOnly(syntaxEslint, PERIODIC, HEARTBEAT_PATH)).not.toContain(RULE);
});

it.each([
  "apps/server/src/testing/fake-herdr-server.ts",
  "apps/server/src/testing/fake-herdr-heartbeat-other.ts",
  "apps/server/src/testing/other-fixture.ts",
  "apps/server/src/testing/fake-herdr-heartbeat.test.ts",
])("别的文件里写 setInterval 照样被拦：%s", async (path) => {
  expect(await lintRepoSnippetSyntaxOnly(syntaxEslint, PERIODIC, path)).toContain(RULE);
});
