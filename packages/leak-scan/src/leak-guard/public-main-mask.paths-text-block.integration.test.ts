/**
 * 放过公开路径以后照样要拦的：命中段里有路径外面的字、路径不是整条、换了写法、主干上没有。
 * 每条先确认不放行时确实命中，免得测试空过。原话、路径全是现造的。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_BLOCKED,
  commitPaths,
  createRepo,
  createWorld,
  hitsWithoutPublicMain,
  judge,
  ownerSaid,
  pushBranch,
  type Repo,
  type Verdicts,
  type World,
} from "../testing/public-main-paths-test-fixture.ts";

const DIR = "packages/relay-station/src/inbound-queue/retry-policy/dead-letter";
const FILE = "backoff-window-handler-for-poison-message-replay-budget-guard.ts";
const PUBLIC_A = `${DIR}/${FILE}`;
const PUBLIC_B = `${DIR}/spread-schedule-planner-for-delayed-redelivery-attempt-counter-table.ts`;
const NEVER_ON_MAIN = `${DIR}/shadow-ledger-exporter-for-quarantined-envelope-audit-trail-dump.ts`;
const SHORT_WORDS = "这个先别动";
const HEAD = "上线那天晚上先别急着合";
const TAIL = "等我亲自看过日志再说";
const SHORT_HEAD = "先别急着合";
const SHORT_TAIL = "我看过再说";
const OTHER_QUOTE = "周五之前不要动账单那套对账脚本等我回来再定";

let world: World;
let repo: Repo;

beforeAll(() => {
  world = createWorld();
  repo = createRepo(world, "shared");
  commitPaths(world, repo.repoDir, [PUBLIC_A, PUBLIC_B]);
  pushBranch(world, repo.repoDir);
});

afterAll(() => {
  world.dispose();
});

/** 交办人说过 `said`，外发 `text`：先确认不放行时命中，再给出放过公开路径以后三条路的判定。 */
async function judgeSaid(said: readonly string[], text: string): Promise<Verdicts> {
  const owner = ownerSaid(world, said);
  expect(hitsWithoutPublicMain(owner, text)).toBe(true);
  return judge(world, owner, repo.repoDir, text);
}

describe("第 1 条：路径中间、前后夹着别的话", () => {
  it.each([
    ["前面，同一行", `${SHORT_WORDS} ${PUBLIC_A}`],
    ["前面，分两行", `${SHORT_WORDS}\n${PUBLIC_A}`],
    ["后面，同一行", `${PUBLIC_A} ${SHORT_WORDS}`],
    ["后面，分两行", `${PUBLIC_A}\n${SHORT_WORDS}`],
    ["两条路径中间，同一行", `${PUBLIC_A} ${SHORT_WORDS} ${PUBLIC_B}`],
    ["两条路径中间，分行", `${PUBLIC_A}\n${SHORT_WORDS}\n${PUBLIC_B}`],
    ["前后各只有一个字", `改 ${PUBLIC_A} 删`],
  ])("照拦：%s", async (label, text) => {
    expect(await judgeSaid([text], text), label).toEqual(ALL_BLOCKED);
  });

  // 反引号里的路径在去代码那一趟里本来就会删掉，两截要更短，才能只靠原样那一趟命中。
  it.each([
    ["裸路径", HEAD, PUBLIC_A, TAIL],
    ["反引号里的路径", SHORT_HEAD, `\`${PUBLIC_A}\``, SHORT_TAIL],
  ])("先照原样算命中再看放不放：去掉路径后两截都不够长，仍然拦（%s）", async (label, head, path, tail) => {
    const text = `${head} ${path} ${tail}`;
    const owner = ownerSaid(world, [text]);
    const pieces = [head, tail, `${head} ${tail}`, `${head}\n${tail}`];
    expect(pieces.map((piece) => hitsWithoutPublicMain(owner, piece))).toEqual([false, false, false, false]);
    expect(hitsWithoutPublicMain(owner, text)).toBe(true);

    expect(await judge(world, owner, repo.repoDir, text), label).toEqual(ALL_BLOCKED);
  });

  it("交办人单说过这条路径、也说过带话的整句：外发整句照拦", async () => {
    const sentence = `${SHORT_WORDS} ${PUBLIC_A}`;
    expect(await judgeSaid([PUBLIC_A, sentence], sentence)).toEqual(ALL_BLOCKED);
  });

  it.each([
    ["同一行", " "],
    ["分两行", "\n"],
  ])("清单之外另有一句够长的原话，%s：照拦（不能只看分最高的那段）", async (label, gap) => {
    const list = `${PUBLIC_A}\n${PUBLIC_B}`;
    expect(await judgeSaid([list, OTHER_QUOTE], `${list}${gap}${OTHER_QUOTE}`), label).toEqual(ALL_BLOCKED);
  });
});

describe("第 2 条：主干上没有的新文件名", () => {
  it("单独一条照拦", async () => {
    expect(await judgeSaid([NEVER_ON_MAIN], NEVER_ON_MAIN)).toEqual(ALL_BLOCKED);
  });

  it("混在公开路径清单里照拦", async () => {
    const list = `${PUBLIC_A}\n${NEVER_ON_MAIN}\n${PUBLIC_B}`;
    expect(await judgeSaid([list], list)).toEqual(ALL_BLOCKED);
  });
});

describe("第 4 条：换个分隔写法", () => {
  it.each([
    ["反斜杠", PUBLIC_A.replaceAll("/", "\\")],
    ["全角斜杠", PUBLIC_A.replaceAll("/", "／")],
    ["斜杠两边加空格", PUBLIC_A.replaceAll("/", " / ")],
    ["大于号", PUBLIC_A.replaceAll("/", " > ")],
    ["空格", PUBLIC_A.replaceAll("/", " ")],
    ["连字符", PUBLIC_A.replaceAll("/", "-")],
    ["点", PUBLIC_A.replaceAll("/", ".")],
    ["双冒号", PUBLIC_A.replaceAll("/", "::")],
    ["拆成几段逐行写", PUBLIC_A.split("/").join("\n")],
    ["在斜杠后断行", `${DIR}/\n${FILE}`],
    ["在一段中间断行", PUBLIC_A.replace("inbound-queue", "inbound-\nqueue")],
    ["大小写换过", PUBLIC_A.replace("relay-station", "Relay-Station")],
  ])("照拦：%s", async (label, text) => {
    expect(await judgeSaid([PUBLIC_A], text), label).toEqual(ALL_BLOCKED);
  });
});

describe("第 5 条：只是公开路径的一截，或后面接着别的字", () => {
  it.each([
    ["只写目录", DIR],
    ["目录带斜杠", `${DIR}/`],
    ["只写文件名", FILE],
    ["少开头一段", PUBLIC_A.replace("packages/", "")],
    ["少中间一段", PUBLIC_A.replace("inbound-queue/", "")],
    ["少扩展名", PUBLIC_A.replace(/\.ts$/u, "")],
    ["扩展名多一个字母", `${PUBLIC_A}x`],
    ["后面接汉字", `${PUBLIC_A}副本`],
    ["后面接 .bak", `${PUBLIC_A}.bak`],
    ["后面接 -old", `${PUBLIC_A}-old`],
    ["后面接 ~", `${PUBLIC_A}~`],
    ["后面接斜杠", `${PUBLIC_A}/`],
    ["后面再接一段", `${PUBLIC_A}/extra`],
    ["前面粘着字母", `x${PUBLIC_A}`],
    ["接在更长的路径后面", `vendor-copy/${PUBLIC_A}`],
    ["前面多一个斜杠", `/${PUBLIC_A}`],
    ["前面是上级目录", `../${PUBLIC_A}`],
    ["两条路径粘在一起", `${PUBLIC_A}${PUBLIC_B}`],
    ["两条路径用斜杠连着", `${PUBLIC_A}/${PUBLIC_B}`],
  ])("照拦：%s", async (label, text) => {
    // 交办人说过的就是外发的这一串，另外还说过两条完整路径。
    const said = [text.startsWith("/") ? text.slice(1) : text, `${PUBLIC_A}\n${PUBLIC_B}`];
    expect(await judgeSaid(said, text), label).toEqual(ALL_BLOCKED);
  });
});
