// 验收测试：#1342 真起后台走通一遍：组员用瘦命令行报、负责人用瘦命令行答、再答一次、问法改了再拿旧的答；收件箱里是已答，
// 看板事件流里有不带答复原文的 inbox_changed。规则和边界在 work-group-answer-service.test.ts 里测，这里不重测。
// 后台用假 herdr-core；命令的 HOME 是临时目录，PATH 最前面放一个什么都不做的假 hc。
import { execFile } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentIdSchema, LOCAL_MACHINE_CODE, ProjectIdSchema } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import { BoardStream } from "../testing/project-other-group-upgrade-test-fixture.ts";
import { PROJECT_ID, addMember, boot, call, createHarness, okJson, runCleanups, startGroup, type Harness } from "../testing/work-groups-805-test-fixture.ts";

const streams: BoardStream[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.close();
  await runCleanups();
});

const TEXT = "选 A，**先不做迁移。**周五再说";
interface CliRun {
  readonly code: number;
  readonly output: string;
}
type Cli = (...args: readonly string[]) => Promise<CliRun>;

/** 投放给角色的那份单文件命令；凭证绑着 `terminal` 这个 AI。 */
function thinCli(h: Harness, server: RunningServer, groupId: string, role: string, terminal: string): Cli {
  const dir = join(h.root, `cli-${terminal}`);
  mkdirSync(dir);
  const apiUrl = `${server.baseUrl}/api`;
  const { token } = server.authService.issueCredential({
    kind: "role", role, machineCode: LOCAL_MACHINE_CODE, projectId: ProjectIdSchema.parse(PROJECT_ID), workGroupId: `${LOCAL_MACHINE_CODE}:${groupId}`, issueNumber: 123456,
  }, undefined, { boundAgentId: AgentIdSchema.parse(`${LOCAL_MACHINE_CODE}:${terminal}`) });
  const files = { script: join(dir, "orca.cjs"), token: join(dir, "token.json"), hc: join(dir, "hc") };
  const scriptTmp = `${files.script}.${String(process.pid)}.tmp`;
  writeFileSync(scriptTmp, buildThinOrcaCliScript(), { mode: 0o700 });
  renameSync(scriptTmp, files.script);
  writeFileSync(files.token, JSON.stringify({ token, backendUrl: apiUrl }), { mode: 0o600 });
  const hcTmp = `${files.hc}.${String(process.pid)}.tmp`;
  writeFileSync(hcTmp, `#!/bin/sh\nif [ "$1" = get ]; then printf '{"labels":{}}\\n'; fi\n`, { mode: 0o755 });
  renameSync(hcTmp, files.hc);
  const env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, HC_TERMINAL_ID: terminal, ORCA_TOKEN_FILE: files.token, ORCA_API_URL: apiUrl, ORCA_WORK_GROUP_ID: groupId };
  return (...args) => new Promise((done) => {
    execFile(process.execPath, [files.script, "work-group", ...args], { env, timeout: 4_000 }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, output: `${stdout}${stderr}` });
    });
  });
}

const decide = (question: string, ...extra: readonly string[]): string[] =>
  ["report", "decide", "--question", question, "--option", "现在迁", "--option", "先不迁", "--option", "只迁一半", "--recommendation", "先不迁", "--reason", "没有回滚窗口", ...extra];

/** 报完「要你定」，瘦命令行印出来的那个编号。 */
function printedId(output: string): string {
  const id = /[\w:.-]+#\d+/u.exec(output)?.[0];
  if (id === undefined) throw new Error(`没印编号：${output}`);
  return id;
}

const InboxSchema = z.looseObject({ inbox: z.array(z.looseObject({ id: z.string(), ask: z.unknown().optional(), answer: z.unknown().optional(), supersededBy: z.unknown().optional() })) });
async function readInbox(server: RunningServer, groupId: string) {
  return InboxSchema.parse(okJson(await call(server, "GET", `/work-groups/${groupId}`), "workGroups.get")).inbox;
}

it("组员报、负责人答、再答一次、拿旧问法答、只记一笔：收件箱和事件流都对得上", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, "m1:t5", groupId);
  const stream = await BoardStream.open(server, null);
  streams.push(stream);
  const [lead, worker] = [thinCli(h, server, groupId, "lead", "t1"), thinCli(h, server, groupId, "worker", "t5")];
  const ok = async (run: Promise<CliRun>): Promise<string> => {
    const { code, output } = await run;
    expect(code, output).toBe(0);
    return output;
  };

  const first = printedId(await ok(worker(...decide("要不要现在迁移？", "--if-undecided", "发布往后推", "--option-effect", "1:money,irreversible", "--option-effect", "2:none"))));
  await ok(lead("answer", first, TEXT));
  expect(await ok(lead("answer", first, "改主意了")), "印出上次答的").toContain(TEXT);
  expect(h.core.sendsTo("m1:t5").map((send) => send.text)).toEqual([expect.stringContaining(TEXT)]);

  const second = printedId(await ok(worker(...decide("要人去点一下吗？", "--needs", "act", "--step", "打开设置", "--step", "点同意", "--device", "phone"))));
  const third = printedId(await ok(worker(...decide("只迁一半行不行？", "--replaces", second))));
  const stale = await lead("answer", second, TEXT);
  expect(stale.code, stale.output).toBe(1);
  expect(stale.output).toContain("只迁一半行不行？");
  for (const bad of [["--option-effect", "1:money", "--option-effect", "1:out"], ["--option-effect", "4:money"]]) {
    expect((await worker(...decide("写错的后果", ...bad))).code, bad.join(" ")).not.toBe(0);
  }
  await ok(worker("answer", third, "当面说过了", "--received"));

  const inbox = await readInbox(server, groupId);
  const effects = [{ costsMoney: true, sendsOut: false, irreversible: true }, { costsMoney: false, sendsOut: false, irreversible: false }, null];
  expect(inbox).toMatchObject([
    { id: "t5#1", ask: { ifUndecided: "发布往后推", optionEffects: effects }, answer: { text: TEXT, via: "sent", by: { kind: "lead" } } },
    { id: "t5#2", ask: { needs: "act", steps: ["打开设置", "点同意"], device: "phone" }, supersededBy: "t5#3" },
    { id: "t5#3", ask: { version: 2 }, answer: { text: "当面说过了", via: "received" } },
  ]);
  await vi.waitFor(() => {
    const changes = stream.frames.map((frame) => frame.data).filter((data) => data?.["kind"] === "inbox_changed");
    expect(changes, "三次报、一次答、一次只记").toHaveLength(5);
    for (const change of changes) expect(change).toMatchObject({ projectId: PROJECT_ID, groupId });
  }, { timeout: 2_000, interval: 20 });
  expect(JSON.stringify(stream.frames)).not.toContain("先不做迁移");
  expect(await ok(worker("report", "stuck", "--where", "build", "--tried", "rerun", "--needs", "token")), "别的上报照旧不印").toBe("");
});
