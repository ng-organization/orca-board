// #1461 验收测试（标准 1、4、7）：密钥前后紧挨符号，提交前、推送前、CI 全历史扫描、gh 外发四个真入口都拦得住，提示里不带被拦的内容。
// 每条规则逐个符号的大表在 packages/leak-scan/src/testing/key-next-to-symbols.acceptance.e2e.test.ts；推送通知过滤在 apps/server/src/testing/。
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { checkGhInvocation } from "../../check-outbound-github.ts";
import { buildFakeStripeKey, type spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { createOutboundGhFixture, type OutboundGhFixture } from "../outbound-github/outbound-gh-test-fixture.ts";
import { createHooksTestFixture, prepareWorkflowScan, type HooksTestFixture } from "./hooks-test-fixture.ts";

const SECRETS_WORKFLOW = resolve(import.meta.dirname, "../../../.github/workflows/secrets.yml");
const KEY = buildFakeStripeKey();
const LEAKING_LINES: readonly (readonly [string, string])[] = [
  ["后面紧挨 @", `连接串 ${KEY}@db.example.invalid`],
  ["后面紧挨 _", `文件名 ${KEY}_backup`],
  ["前面紧挨 _", `变量 prod_${KEY}`],
];
const CLEAN_LINE = "变量 desk_live_dashboardrefresh@next 和 user@example.invalid 都是普通文字";

interface Verdict {
  readonly blocked: boolean;
  readonly message: string;
}

let hooks: HooksTestFixture;
let outbound: OutboundGhFixture;

beforeAll(async () => {
  outbound = await createOutboundGhFixture();
});

beforeEach(async () => {
  hooks = await createHooksTestFixture();
});

afterEach(async () => {
  await hooks.cleanup();
});

afterAll(async () => {
  await outbound.cleanup();
});

function toVerdict(result: Awaited<ReturnType<typeof spawnCommand>>): Verdict {
  const message = `${result.stdout}${result.stderr}`;
  // 退出码非 0 也可能是工具没跑起来；提示里说检出了才算拦下。
  if (result.code !== 0 && !message.includes("检出")) throw new Error("扫描没跑成，不是拦下");
  return { blocked: result.code !== 0, message };
}

async function preCommit(line: string): Promise<Verdict> {
  await writeFile(join(hooks.repoDir, "note.txt"), `${line}\n`, "utf8");
  await hooks.git(["add", "note.txt"]);
  return toVerdict(await hooks.runPreCommit());
}

async function prePush(line: string): Promise<Verdict> {
  const oldSha = await hooks.git(["rev-parse", "HEAD"]);
  const newSha = await hooks.commitFile("note.txt", `${line}\n`, "add note");
  return toVerdict(await hooks.runPrePush({ url: await hooks.pushUrlOf("origin"), newSha, oldSha }));
}

async function ciFullHistory(line: string): Promise<Verdict> {
  await hooks.commitFile("note.txt", `${line}\n`, "add note");
  await hooks.commitFile("note.txt", "已经删掉\n", "remove note");
  const workflow = await readFile(SECRETS_WORKFLOW, "utf8");
  const command = /-\s*name:\s*Scan all commits[\s\S]*?^\s*run:\s*'(.+)'$/mu.exec(workflow)?.[1];
  if (command === undefined) throw new Error("secrets.yml 里找不到 Scan all commits 的 run 命令");
  const runScan = await prepareWorkflowScan(hooks, command);
  return toVerdict(await runScan());
}

async function ghOutbound(line: string): Promise<Verdict> {
  const decision = await checkGhInvocation(["issue", "comment", "1", "--body", line], outbound.createTestDeps());
  return { blocked: decision.action === "deny", message: decision.action === "deny" ? decision.reason : "" };
}

const ENTRIES: readonly { readonly entry: string; readonly run: (line: string) => Promise<Verdict> }[] = [
  { entry: "提交前", run: preCommit },
  { entry: "推送前", run: prePush },
  { entry: "CI 全历史扫描", run: ciFullHistory },
  { entry: "gh 外发", run: ghOutbound },
];

const LEAK_TABLE = ENTRIES.flatMap(({ entry, run }) =>
  LEAKING_LINES.map(([shape, line]) => ({ entry, shape, run, line })),
);

it.each(LEAK_TABLE)("$entry：密钥$shape，拦下，提示里不带内容", async ({ run, line }) => {
  const verdict = await run(line);
  expect(verdict.blocked).toBe(true);
  expect(verdict.message.includes(KEY), "提示里带了密钥").toBe(false);
  expect(verdict.message.includes(line), "提示里带了整行内容").toBe(false);
});

it.each(ENTRIES)("$entry：平常的文字照旧放行", async ({ run }) => {
  expect(await run(CLEAN_LINE)).toMatchObject({ blocked: false });
});
