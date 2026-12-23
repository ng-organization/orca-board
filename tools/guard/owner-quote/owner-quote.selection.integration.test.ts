// 哪些算交办人的话：AI 回话、工具结果、系统附加、hc 外壳里转来的、角色对话都不收，其余照收。
// 在测试进程里直接调命令行入口；经真进程的边界见 owner-quote.e2e.test.ts。
import { afterAll, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import {
  NEGATIVES,
  OWNER,
  POSITIVES,
  check,
  createWorkspace,
  foundAmong,
  matcherOf,
  ownerMessagesOf,
  update,
} from "./owner-quote-test-fixture.ts";
import { ROLE_MARKER, fakeQuote, writeAgyConversation, writeClaudeConversation, type Conversation } from "./owner-quote-role-test-fixture.ts";

afterAll(cleanupGuardTempDirs);

it("两份对话里挑出的正好是交办人说的 5 句；夹带原话的查到、不夹的查不到，mode 和 scoreUnits 跟参考比对一致", async () => {
  const ws = await createWorkspace();
  const messages = ownerMessagesOf(ws);
  expect(messages).toEqual([OWNER.zhCard, OWNER.zhReport, OWNER.enDeploy, OWNER.zhMoney, OWNER.enExport]);
  const reference = matcherOf(messages);
  const expected = (label: string, text: string, matched: boolean): unknown => {
    const r = reference.inspect(text);
    return { label, matched, mode: matched ? r.mode : null, scoreUnits: r.mode === "unstripped" ? r.unstrippedScoreUnits : r.proseScoreUnits };
  };
  const rows = [];
  for (const { label, text } of [...POSITIVES, ...NEGATIVES]) rows.push({ label, ...(await check(ws, text)) });
  expect(rows).toEqual([
    ...POSITIVES.map((s) => expected(s.label, s.text, true)),
    ...NEGATIVES.map((s) => expected(s.label, s.text, false)),
  ]);
  expect(new Set(rows.map((r) => r.mode)), "两种比对模式都要走到").toEqual(new Set(["prose", "unstripped", null]));
});

const OPEN = '<hc from="t3 lead">';
const OPEN_REACH = '<hc from="t7 lead-demo" reach="hc send t7 when done or stuck">';

interface SelectionCase {
  readonly label: string;
  /** 头几条消息、建库以后才追加的一条；`{名字}` 换成一句编出来的原话。 */
  readonly turns: readonly string[];
  readonly appended: string;
  /** 查得到的几句；其余都应查不到。 */
  readonly found: readonly string[];
}

const CASES: readonly SelectionCase[] = [
  { label: "整条是外壳", turns: [`${OPEN}{壳里}</hc>`], appended: `${OPEN_REACH}\n{追加}\n</hc>`, found: [] },
  { label: "外壳带 reach", turns: [`${OPEN_REACH}\n{壳里}\n</hc>`], appended: "{追加}", found: ["追加"] },
  { label: "外壳前后有空白", turns: [`\n  \n\t${OPEN}\n\n  {壳里}\n\n</hc>\t \n\n`], appended: `${OPEN}{追加}</hc>`, found: [] },
  { label: "外壳前后有自己打的字", turns: [`{前面}\n\n${OPEN_REACH}\n{壳里}\n</hc>\n\n{后面}`], appended: "{追加}", found: ["前面", "后面", "追加"] },
  { label: "只有开头标记", turns: [`${OPEN}\n{没合上}\n`], appended: `${OPEN}{追加}`, found: ["没合上", "追加"] },
  { label: "没记号的外壳打头", turns: [`${OPEN}{壳里}</hc>`, "{后来}"], appended: "{追加}", found: ["后来", "追加"] },
  { label: "外壳包着记号", turns: [`${OPEN_REACH}${ROLE_MARKER} worker.simple demo\n{提示}\n</hc>`, "{后来}"], appended: "{追加}", found: [] },
  { label: "外壳和记号隔着换行", turns: [`${OPEN}\n${ROLE_MARKER} worker\n{提示}\n</hc>`, "{后来}"], appended: "{追加}", found: [] },
  { label: "外壳和记号隔着空白", turns: [`${OPEN} \t ${ROLE_MARKER} worker\n{提示}\n</hc>`, "{后来}"], appended: "{追加}", found: [] },
  { label: "两层外壳包着记号", turns: [`${OPEN}\n${OPEN_REACH}\n${ROLE_MARKER} worker\n{提示}\n</hc></hc>`, "{后来}"], appended: "{追加}", found: [] },
  { label: "记号打头", turns: [`${ROLE_MARKER} deps-auditor\n{提示}`, "{后来}"], appended: "{追加}", found: [] },
  { label: "空白后面是记号", turns: [`\n  ${ROLE_MARKER}\n{提示}`, "{后来}"], appended: "{追加}", found: [] },
  { label: "记号在第一条中间", turns: [`派给助手的提示开头会带 ${ROLE_MARKER} 这个记号。{第一条}`, "{后来}"], appended: "{追加}", found: ["第一条", "后来", "追加"] },
  { label: "记号在第二条开头", turns: ["{第一条}", `${ROLE_MARKER} helper\n{后来}`], appended: "{追加}", found: ["第一条", "后来", "追加"] },
];

type Writer = (root: { readonly claudeRoot: string; readonly agyRoot: string }, id: string, turns: readonly { text: string; at: number }[]) => Conversation;

const claudeWriter = (realisticOpening: boolean): Writer => (ws, id, turns) =>
  writeClaudeConversation(ws.claudeRoot, { sessionId: id, cwd: "/tmp/selection-repo", turns, realisticOpening });

const FORMATS: readonly { readonly format: string; readonly write: Writer }[] = [
  { format: "Claude Code", write: claudeWriter(false) },
  { format: "Claude Code（真实开头：先有 isMeta 和系统提醒）", write: claudeWriter(true) },
  { format: "agy", write: (ws, id, turns) => writeAgyConversation(ws.agyRoot, { sessionId: id, turns }) },
];

const NAME_RE = /\{([^}]+)\}/gu;

/** 一个情形里所有句子的全名（带情形名，免得不同情形共用一句）。 */
function namesIn(c: SelectionCase): string[] {
  return [...c.turns, c.appended].flatMap((t) => [...t.matchAll(NAME_RE)].map((m) => `${c.label}/${m[1] ?? ""}`));
}

function render(c: SelectionCase, template: string): string {
  return template.replace(NAME_RE, (braced) => fakeQuote(`${c.label}/${braced.slice(1, -1)}`));
}

/** 去掉外壳标记和角色记号，别的字一个不动。 */
function withoutMarks(template: string): string {
  return template.replace(/<hc [^>]*>|<\/hc>/gu, "").replaceAll(ROLE_MARKER, "");
}

it.each(FORMATS)("$format：hc 外壳里的、角色对话里的都查不到，外壳外面的、记号位置不对的照旧查得到；建库后追加的一条也一样", async ({ write }) => {
  const names = CASES.flatMap(namesIn);
  const at = Date.now() - 3_600_000;
  const results = [];
  for (const strip of [(t: string) => t, withoutMarks]) {
    const ws = await createWorkspace();
    const text = (c: SelectionCase, template: string): string => render(c, strip(template));
    const conversations = CASES.map((c, i) => write(ws, `selection-${String(i)}`, c.turns.map((t) => ({ text: text(c, t), at }))));
    expect((await update(ws)).files).toBe(CASES.length + 2);
    for (const [i, c] of CASES.entries()) conversations[i]?.append({ text: text(c, c.appended), at });
    results.push(await foundAmong(ws, names));
    expect((await check(ws, OWNER.zhCard)).matched, "原有对话里的原话照旧查得到").toBe(true);
  }
  // 第二份只少了标记，每句都查得到：说明上面查不到是标记挡下的，不是夹具没写对。
  expect(results).toEqual([CASES.flatMap((c) => c.found.map((name) => `${c.label}/${name}`)), names]);
});
