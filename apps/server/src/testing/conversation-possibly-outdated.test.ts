// 验收：定位一时失败、顶上旧对话时，带上「可能不是最新的」和固定的原因词；自由文字不出后台。
// 走真的 HTTP 接口（进程内），夹具与 owner-send-degrade-retry.api.test.ts 共用。
import { GetConversationOutputSchema, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import {
  KNOWN_REPLY_MARK, LOCAL_AGENT, REMOTE_AGENT, createDegradeHarness, type DegradeHarness,
} from "./session-locate-degrade-test-fixture.ts";

const PageSchema = z.looseObject({ mode: z.string(), possiblyOutdated: z.unknown().optional() });
const opened: DegradeHarness[] = [];
afterEach(() => { for (const harness of opened.splice(0)) harness.close(); });

function open(agentId: typeof LOCAL_AGENT): DegradeHarness {
  const harness = createDegradeHarness({ agentId, status: "idle" });
  opened.push(harness);
  harness.seedKnownSession();
  return harness;
}

/** 旧对话照样显示；返回对外输出和原文。 */
async function readOldConversation(h: DegradeHarness): Promise<{ readonly outdated: unknown; readonly text: string }> {
  const { status, text } = await h.getConversation();
  expect(status).toBe(200);
  expect(text).toContain(KNOWN_REPLY_MARK);
  const page = PageSchema.parse(GetConversationOutputSchema.parse(parseJson(text, z.unknown())));
  expect(page.mode).toBe("conversation");
  return { outdated: page.possiblyOutdated, text };
}

const REMOTE_FILE = [
  { type: "user", timestamp: "2026-12-20T09:00:01.000Z", message: { content: "进度怎么样" } },
  { type: "assistant", timestamp: "2026-12-20T09:00:02.000Z", message: { content: [{ type: "text", text: KNOWN_REPLY_MARK }] } },
].map((line) => `${JSON.stringify(line)}\n`).join("");

type ExecResult = ReturnType<typeof fakeHcExecResult>;

/** 另一台电脑：定位脚本按给的结果回，读对话文件照常。 */
function openRemote(locate: ExecResult): DegradeHarness {
  const h = open(REMOTE_AGENT);
  h.execOnMachine.mockImplementation(({ argv }) => Promise.resolve(argv[0] === "python3"
    ? locate
    : fakeHcExecResult({ stdout: `OK 77 ${String(Buffer.byteLength(REMOTE_FILE))} 1766000000 0\n${REMOTE_FILE}` })));
  return h;
}

it.each(["timeout", "exit"] as const)("[第 3 行] 本机列进程失败（%s）：旧对话照样显示，原因是 local_probe_failed", async (failure) => {
  const h = open(LOCAL_AGENT);
  h.control.failure = failure;
  const { outdated, text } = await readOldConversation(h);
  expect(outdated).toEqual({ reason: "local_probe_failed" });
  expect(text).not.toMatch(/list_processes|SIGTERM|exit_2|ps -eo/u);
});

it("[照旧][第 3 行] 定位正常时不带「可能不是最新的」", async () => {
  expect((await readOldConversation(open(LOCAL_AGENT))).outdated).toBeUndefined();
});

it.each(["remote_lsof_failed", "remote_script_failed"])("[第 3 行] 另一台电脑报的是认得的词 %s：照用", async (reason) => {
  const h = openRemote(fakeHcExecResult({ stdout: `${JSON.stringify({ kind: "temporarily_unavailable", reason })}\n` }));
  expect((await readOldConversation(h)).outdated).toEqual({ reason });
});

it("[第 3 行] 另一台电脑上的定位命令超时：remote_exec_timeout", async () => {
  const h = openRemote(fakeHcExecResult({ timedOut: true }));
  expect((await readOldConversation(h)).outdated).toEqual({ reason: "remote_exec_timeout" });
});

it("[第 3 行] 另一台电脑报的是不认得的自由文字：换成 remote_script_failed，原文不出现", async () => {
  const h = openRemote(fakeHcExecResult({ stdout: `${JSON.stringify({ kind: "temporarily_unavailable", reason: "ps_exit_7_/srv/secret-dir" })}\n` }));
  const { outdated, text } = await readOldConversation(h);
  expect(outdated).toEqual({ reason: "remote_script_failed" });
  expect(text).not.toContain("secret-dir");
});
