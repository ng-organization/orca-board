// #371 验收预写（307-5）：第 3 条「本机排除清单」和第 4 条「已入库的对话后来被认成角色对话，下一次 update 之后不再命中」。
// 只测外面看得到的：`node tools/guard/owner-quote/owner-quote.ts update|check` 的退出码、那一行 JSON 和标准错误。
// 夹具摆法、子进程环境、清单的默认位置和每行写法、--exclude-file 参数见 owner-quote-role-test-fixture.ts。
// 第 3 条里「替身照『查不了就不放行』处理」见 tools/guard/outbound-github/outbound-github.owner-quote-exclude-list.acceptance.e2e.test.ts
// 和 tools/guard/git-push/git-push.owner-quote-exclude-list.acceptance.e2e.test.ts。
// 第 3 条的清单每个情形用一个新缓存目录（不让第 4 条的「清单改了以后缓存怎么跟上」掺进来）；第 4 条专门测同一份缓存。
// agy 的对话记录里没有工作目录，「工作目录前缀」只拿 Claude Code 的对话测。
// 第 6 条（真实效果）负责人量，第 7 条（check 和 CI）判单时看，都不写成测试。
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NEGATIVES, POSITIVES, removeWorkspace } from "./owner-quote-test-fixture.ts";
import {
  FOUND,
  NOT_FOUND,
  checkQuote,
  createRoleWorkspace,
  expectedSelfCheck,
  runSub,
  selfCheckProbes,
  updateOk,
  writeAgyConversation,
  writeClaudeConversation,
  writeExcludeList,
  type Conversation,
  type Probe,
  type RoleWorkspace,
  type RunOptions,
  type Verdict,
} from "./owner-quote-role-test-fixture.ts";

const Q = {
  claudeSession: "导出的表格文件名里带上导出的日期和筛选条件，免得下载了好几份以后分不清哪一份是哪一份",
  agySession: "批量删除之前弹一个确认框，写清楚一共要删多少条，并且要求用户手动输入数字以后才能确认",
  prefixA: "首页的公告栏最多同时显示三条，多出来的折叠起来，点更多才展开，过期的公告自动下线",
  prefixB: "帮助中心的文章底部加一个这篇有没有帮到你的按钮，统计结果每个月汇总一次发给写文章的人",
  sameCwdOther: "通知中心里的消息按类别分成系统、订单、活动三个标签页，每个标签页上显示各自的未读数",
  agyOther: "深色模式下图表的配色要重新挑一遍，保证相邻两种颜色在灰度打印时也能分得清楚",
} as const;

const SESSION = {
  claude: "5a7c9e1b-3d50-4f62-8b4d-6f8a0c2e4d71",
  agy: "b3d5f7a9-1c2e-4a40-9f6b-8d0e2c4a6f95",
  sameCwdOther: "0e2a4c6f-8b1d-4d39-a5e7-9c1b3d5f7e28",
  agyOther: "f6b8d0e2-4a3c-4e57-8c9f-1a3b5d7f9c04",
} as const;

const MAIN_CWD = "/tmp/main-repo";
const ROLE_PREFIX = "/tmp/role-worktrees";

let ws: RoleWorkspace | undefined;
let convs: Record<keyof typeof Q, Conversation> | undefined;

beforeEach(() => {
  const w = createRoleWorkspace();
  const at = Date.now() - 3_600_000;
  convs = {
    claudeSession: writeClaudeConversation(w, { sessionId: SESSION.claude, cwd: MAIN_CWD, turns: [{ text: Q.claudeSession, at }] }),
    agySession: writeAgyConversation(w, { sessionId: SESSION.agy, turns: [{ text: Q.agySession, at }] }),
    prefixA: writeClaudeConversation(w, { sessionId: "7c9e1a3b-5d6f-4a82-b0c4-2e4f6a8c0d13", cwd: `${ROLE_PREFIX}/alpha`, turns: [{ text: Q.prefixA, at }] }),
    prefixB: writeClaudeConversation(w, { sessionId: "9e1a3c5d-7f80-4ba4-82d6-4a6c8e0b2f35", cwd: `${ROLE_PREFIX}/beta/sub`, turns: [{ text: Q.prefixB, at }] }),
    sameCwdOther: writeClaudeConversation(w, { sessionId: SESSION.sameCwdOther, cwd: MAIN_CWD, turns: [{ text: Q.sameCwdOther, at }] }),
    agyOther: writeAgyConversation(w, { sessionId: SESSION.agyOther, turns: [{ text: Q.agyOther, at }] }),
  };
  ws = w;
});

afterEach(() => {
  removeWorkspace(ws);
  ws = undefined;
  convs = undefined;
});

function workspace(): RoleWorkspace {
  if (ws === undefined) throw new Error("夹具没建好");
  return ws;
}

function allConvs(): Record<keyof typeof Q, Conversation> {
  if (convs === undefined) throw new Error("夹具没建好");
  return convs;
}

const KEYS = ["claudeSession", "agySession", "prefixA", "prefixB", "sameCwdOther", "agyOther"] as const satisfies readonly (keyof typeof Q)[];

/** 六句各查一次（每个情形用自己的缓存目录），返回 {句子名: 结果}。 */
async function checkAll(w: RoleWorkspace, opts: RunOptions): Promise<Record<string, Verdict>> {
  const out: Record<string, Verdict> = {};
  for (const key of KEYS) out[key] = await checkQuote(w, Q[key], opts);
  return out;
}

/** 期望：列出的几句查不到，其余查得到。 */
function expectHidden(...hidden: (keyof typeof Q)[]): Record<string, Verdict> {
  return Object.fromEntries(KEYS.map((key) => [key, hidden.includes(key) ? NOT_FOUND : FOUND]));
}

function freshCache(w: RoleWorkspace, name: string): string {
  return join(w.dir, `cache-${name}`);
}

it("第 3 条：夹具自检——六份对话各一句，都被挑成交办人的话，参考比对查得到、去掉所在对话后查不到", () => {
  const c = allConvs();
  const probes: Probe[] = KEYS.map((key) => ({ label: key, quote: Q[key], conv: c[key] }));
  expect(selfCheckProbes(workspace(), Object.values(c), probes)).toEqual(expectedSelfCheck(probes));
});

it("第 3 条：清单不存在时行为跟现在一样——六句都查得到", async () => {
  const w = workspace();
  const opts = { cacheDir: freshCache(w, "missing") };
  expect(await checkAll(w, opts)).toEqual(expectHidden());
});

it("第 3 条：清单不存在时行为跟现在一样——#320 的正例全部查得到", async () => {
  const w = workspace();
  const opts = { cacheDir: freshCache(w, "missing-positives") };
  const verdicts = [];
  for (const s of POSITIVES) {
    const run = await runSub(w, "check", s.text, opts);
    verdicts.push(run.exitCode);
  }
  expect(verdicts).toEqual(POSITIVES.map(() => 1));
});

it("第 3 条：清单不存在时行为跟现在一样——#320 的负例全部查不到", async () => {
  const w = workspace();
  const opts = { cacheDir: freshCache(w, "missing-negatives") };
  const verdicts = [];
  for (const s of NEGATIVES) {
    const run = await runSub(w, "check", s.text, opts);
    verdicts.push(run.exitCode);
  }
  expect(verdicts).toEqual(NEGATIVES.map(() => 0));
});

it("第 3 条：清单为空（默认位置有个 0 字节的文件）时行为跟现在一样——六句都查得到", async () => {
  const w = workspace();
  writeExcludeList(w.defaultExcludeFile, []);
  expect(await checkAll(w, { cacheDir: freshCache(w, "empty") })).toEqual(expectHidden());
});

it("第 3 条：默认位置的清单里写了 Claude Code 的会话号，那份对话查不到；同一工作目录下别的会话照旧查得到", async () => {
  const w = workspace();
  writeExcludeList(w.defaultExcludeFile, [`session ${SESSION.claude}`]);
  expect(await checkAll(w, { cacheDir: freshCache(w, "claude-session") })).toEqual(expectHidden("claudeSession"));
});

it("第 3 条：默认位置的清单里写了 agy 的对话号，那份对话查不到；别的 agy 对话照旧查得到", async () => {
  const w = workspace();
  writeExcludeList(w.defaultExcludeFile, [`session ${SESSION.agy}`]);
  expect(await checkAll(w, { cacheDir: freshCache(w, "agy-session") })).toEqual(expectHidden("agySession"));
});

it("第 3 条：默认位置的清单里写了工作目录前缀，记录里工作目录以它开头的对话（两份）都查不到，别处的照旧查得到", async () => {
  const w = workspace();
  writeExcludeList(w.defaultExcludeFile, [`cwd ${ROLE_PREFIX}`]);
  expect(await checkAll(w, { cacheDir: freshCache(w, "cwd-prefix") })).toEqual(expectHidden("prefixA", "prefixB"));
});

it("第 3 条：会话号和工作目录前缀写在同一份清单里（夹空行和注释），命中的都查不到", async () => {
  const w = workspace();
  writeExcludeList(w.defaultExcludeFile, ["# 本机旧角色对话", `session ${SESSION.claude}`, "", `session ${SESSION.agy}`, `cwd ${ROLE_PREFIX}`]);
  expect(await checkAll(w, { cacheDir: freshCache(w, "mixed") })).toEqual(expectHidden("claudeSession", "agySession", "prefixA", "prefixB"));
});

it("第 3 条：用 --exclude-file 指定别的位置的清单，照它跳过；默认位置没有清单", async () => {
  const w = workspace();
  const elsewhere = join(w.dir, "elsewhere", "my-exclude.txt");
  writeExcludeList(elsewhere, [`session ${SESSION.agy}`, `cwd ${ROLE_PREFIX}/beta`]);
  const opts = { cacheDir: freshCache(w, "explicit"), args: ["--exclude-file", elsewhere] };
  expect(await checkAll(w, opts)).toEqual(expectHidden("agySession", "prefixB"));
});

it("第 3 条：清单格式写错（不认识的关键字、只有关键字没有值）时，update、check 退出码 2，标准错误报错但不含清单路径和清单里写的路径", async () => {
  const w = workspace();
  const badValue = `${ROLE_PREFIX}/gamma`;
  const cases = [
    { name: "unknown-keyword", lines: [`session ${SESSION.claude}`, `workdir ${badValue}`] },
    { name: "missing-value", lines: [`cwd ${badValue}`, "session"] },
  ];
  const rows = [];
  for (const c of cases) {
    writeExcludeList(w.defaultExcludeFile, c.lines);
    const opts = { cacheDir: freshCache(w, c.name) };
    const update = await runSub(w, "update", "", opts);
    const check = await runSub(w, "check", `按要求：${Q.sameCwdOther}。`, opts);
    for (const [sub, run] of [["update", update], ["check", check]] as const) {
      const output = `${run.stdout}\n${run.stderr}`;
      rows.push({
        case: `${c.name} ${sub}`,
        exitCode: run.exitCode,
        hasError: run.stderr.trim().length > 0,
        leaks: [w.defaultExcludeFile, w.xdgConfigHome, badValue].filter((needle) => output.includes(needle)),
      });
    }
  }
  expect(rows).toEqual(
    cases.flatMap((c) => ["update", "check"].map((sub) => ({ case: `${c.name} ${sub}`, exitCode: 2, hasError: true, leaks: [] }))),
  );
});

it("第 4 条：已入库的对话后来加进清单（会话号；建库时清单文件还不存在），下一次 update 之后它的原话就不再命中", async () => {
  const w = workspace();
  await updateOk(w);
  const before = [await checkQuote(w, Q.claudeSession), await checkQuote(w, Q.agySession)];
  writeExcludeList(w.defaultExcludeFile, [`session ${SESSION.claude}`, `session ${SESSION.agy}`]);
  await updateOk(w);
  const after = await checkAll(w, {});
  expect({ before, after }).toEqual({ before: [FOUND, FOUND], after: expectHidden("claudeSession", "agySession") });
});

it("第 4 条：已入库的对话后来加进清单（工作目录前缀），下一次 update 之后它们的原话就不再命中", async () => {
  const w = workspace();
  await updateOk(w);
  const before = [await checkQuote(w, Q.prefixA), await checkQuote(w, Q.prefixB)];
  writeExcludeList(w.defaultExcludeFile, [`cwd ${ROLE_PREFIX}`]);
  await updateOk(w);
  const after = await checkAll(w, {});
  expect({ before, after }).toEqual({ before: [FOUND, FOUND], after: expectHidden("prefixA", "prefixB") });
});
