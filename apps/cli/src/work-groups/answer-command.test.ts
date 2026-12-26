// 验收测试：#1342 完整版命令 `orca work-group answer <条目编号> "<话>"`，和上报多带的几样（接口口径第 2、4 节，补充二）。
// 只经公开入口 runOrcaCli / createDefaultCliDeps 测；后台用 fetchImpl 假替身，ORCA_HOME 与 home 都在临时目录。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createDefaultCliDeps, runOrcaCli } from "../index.ts";

const GROUP = "wg-1342-aaaaaa";
const TOKEN = "owner_token_0123456789abcdef0123456789abcdef";
const ANSWER_PATH = "/api/work-groups/answer";
const TEXT = "选 A，**先不做迁移。**周五再说";
const FIRST_ANSWER = { at: "2026-12-20T07:17:00.000Z", by: { kind: "owner", terminalId: null }, text: "上次说的先不迁", via: "sent", deliveredTo: "m1:t5" };
const ASK = {
  question: "只迁一半行不行", options: ["只迁订单表", "全都不迁"], recommendation: "全都不迁", reason: "没有回滚窗口", version: 2,
  since: "2026-12-20T07:00:00.000Z", fromLead: false, issueNumber: 1342, projectId: "repo:0123456789abcdef",
};
const ENTRY = { id: "t5#2", seq: 2, time: "2026-12-20T07:10:00.000Z", from: "t5", role: "worker", kind: "decide", summary: "只迁一半行不行", links: [], read: false, ask: ASK };
const REPLIES: Readonly<Record<string, unknown>> = {
  answered: { status: "answered", entry: { ...ENTRY, answer: { ...FIRST_ANSWER, text: TEXT } } },
  already_answered: { status: "already_answered", entry: { ...ENTRY, answer: FIRST_ANSWER } },
  superseded: { status: "superseded", entry: ENTRY },
};

interface CliRun {
  readonly code: number;
  readonly output: string;
  readonly requests: readonly { readonly target: string; readonly body: unknown }[];
}

async function orca(argv: readonly string[], reply: unknown = REPLIES["answered"], status = 200): Promise<CliRun> {
  const home = await mkdtemp(join(tmpdir(), "orca-answer-cli-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "owner-credential.json"), `${JSON.stringify({ token: TOKEN })}\n`, { mode: 0o600 });
  const requests: { target: string; body: unknown }[] = [];
  const printed: string[] = [];
  const write = (text: string): void => { printed.push(text); };
  const code = await runOrcaCli(argv, createDefaultCliDeps({
    env: { ORCA_HOME: home, HC_SESSION: "orca-answer-unit-session" }, homeDir: home, realHomeDir: home, writeStdout: write, writeStderr: write,
    fetchImpl: async (request) => {
      requests.push({ target: `${request.method} ${new URL(request.url).pathname}`, body: parseJson(await request.text(), z.unknown()) });
      return Response.json(reply, { status });
    },
  }));
  return { code, output: printed.join(""), requests };
}

it.each(["work-group", "work-groups"])("orca %s answer <条目编号> \"<话>\"：发一次 POST /work-groups/answer，编号和话原样带过去", async (form) => {
  const run = await orca([form, "answer", "t5#2", TEXT]);
  expect(run.requests, run.output).toMatchObject([{ target: `POST ${ANSWER_PATH}`, body: { entryId: "t5#2", text: TEXT } }]);
  expect(run.code).toBe(0);
});

it("能写明是哪个组、第几版，也能只记不送", async () => {
  const run = await orca(["work-group", "answer", "t5#2", TEXT, "--group-id", GROUP, "--version", "2", "--received"]);
  expect(run.requests, run.output).toMatchObject([{ body: { entryId: "t5#2", text: TEXT, groupId: GROUP, version: 2, received: true } }]);
});

it("答复以减号开头的，写成 --text 能原样送到", async () => {
  const run = await orca(["work-group", "answer", "t5#2", "--text", "- 先不迁\n- 周五再说"]);
  expect(run.requests, run.output).toMatchObject([{ body: { entryId: "t5#2", text: "- 先不迁\n- 周五再说" } }]);
});

it("以前答过的：退出码 0，印出上次几点答的、答了什么", async () => {
  const run = await orca(["work-group", "answer", "t5#2", TEXT], REPLIES["already_answered"]);
  expect(run.code, run.output).toBe(0);
  expect(run.output).toContain(FIRST_ANSWER.text);
  expect(run.output).toMatch(/[0-9]{2}:17/u);
});

it("问法改过的：退出码 1，印出新问法和选项", async () => {
  const run = await orca(["work-group", "answer", "t5#1", TEXT], REPLIES["superseded"]);
  expect(run.code, run.output).toBe(1);
  for (const part of [ASK.question, ...ASK.options, "t5#2"]) expect(run.output).toContain(part);
});

it("后台报错：退出码不是 0；没写答什么：不发请求", async () => {
  const failed = await orca(["work-group", "answer", "t5#2", TEXT], { code: "BACKEND_UNAVAILABLE", message: "nobody to deliver to" }, 503);
  expect(failed.requests).toHaveLength(1);
  expect(failed.code, failed.output).not.toBe(0);
  const missing = await orca(["work-group", "answer", "t5#2"]);
  expect(missing.requests).toEqual([]);
  expect(missing.code).not.toBe(0);
});

const REPORT = {
  kind: "decide", question: ASK.question, options: ASK.options, recommendation: ASK.recommendation, reason: ASK.reason,
  ifUndecided: "今晚的发布要往后推", optionEffects: [{ costsMoney: true, sendsOut: false, irreversible: false }, null], replaces: "t5#1",
};
const reportArgs = (report: unknown): string[] =>
  ["work-group", "report", "--group-id", GROUP, "--input-json", JSON.stringify({ from: "t5", seq: 2, report })];

it("上报多带的几样原样送到后台；后果跟选项对不上的，当场拒绝、不发请求", async () => {
  const sent = await orca(reportArgs(REPORT), { groupId: GROUP, seq: 2, deliveredReportSeq: 2, deduplicated: false });
  expect(sent.requests, sent.output).toMatchObject([{ target: `POST /api/work-groups/${GROUP}/report`, body: { report: REPORT } }]);
  expect(sent.code).toBe(0);
  const refused = await orca(reportArgs({ ...REPORT, optionEffects: [null] }));
  expect(refused.requests).toEqual([]);
  expect(refused.code).not.toBe(0);
});

it.each([
  ["--not-found", { status: "not_found", entry: { ...ENTRY, check: { askedAt: ENTRY.time, notFoundAt: ENTRY.time, notFoundText: TEXT } } }],
  ["--undoable", {
    status: "pending",
    entry: { ...ENTRY, pending: { text: TEXT, by: FIRST_ANSWER.by, version: 2, acceptedAt: ENTRY.time, sendAt: "2026-12-20T07:10:10.000Z", toLiaison: false } },
  }],
])("%s 办成了：退出码 0，不说成问题已更新、请重新回答", async (flag, reply) => {
  const run = await orca(["work-group", "answer", "t5#2", TEXT, flag], reply);
  expect(run.code, run.output).toBe(0);
  expect(run.output).not.toMatch(/问题已更新|Question updated/u);
});
