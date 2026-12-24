/**
 * 放过公开路径以后照样要拦的：拿路径的几截拼话、路径之间隔了引号、逗号、空格、换行以外的东西。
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
const A = `${DIR}/backoff-window-handler-for-poison-message-replay-budget-guard.ts`;
const B = `${DIR}/spread-schedule-planner-for-delayed-redelivery-attempt-counter-table.ts`;
const ZH_A = "docs/handover/先别急着合.md";
const ZH_B = "docs/handover/等我亲自看过日志.md";

let world: World;
let repo: Repo;

beforeAll(() => {
  world = createWorld();
  repo = createRepo(world, "shared");
  commitPaths(world, repo.repoDir, [A, B, ZH_A, ZH_B]);
  pushBranch(world, repo.repoDir);
});

afterAll(() => {
  world.dispose();
});

/** 交办人说过的就是外发的这段：先确认不放行时命中，再给出放过公开路径以后三条路的判定。 */
async function judgeSaid(text: string): Promise<Verdicts> {
  const owner = ownerSaid(world, [text]);
  expect(hitsWithoutPublicMain(owner, text)).toBe(true);
  return judge(world, owner, repo.repoDir, text);
}

describe("第 8 条：一串真路径中间，拿真路径的几截拼出一句话", () => {
  it.each([
    ["英文几截，空格隔开", `${A}\nbudget-guard delayed-redelivery retry-policy\n${B}`],
    ["英文几截，引号加逗号", [A, "poison-message", "attempt-counter", "dead-letter", B].map((part) => `"${part}"`).join(",\n")],
    ["整段目录夹在中间", `${A}\n${DIR}\n${B}`],
    ["中文文件名的几截拼成一句话", `${A}\n先别急着合，等我亲自看过日志\n${B}`],
    ["两条中文路径之间夹英文路径的几截", `${ZH_A}\npoison-message attempt-counter replay-budget\n${ZH_B}`],
  ])("照拦：%s", async (label, text) => {
    expect(await judgeSaid(text), label).toEqual(ALL_BLOCKED);
  });
});

describe("第 9 条：两条路径之间隔了别的", () => {
  it.each([
    ["斜线", `${A} / ${B}`],
    ["反斜线", `${A} \\ ${B}`],
    ["冒号", `${A}: ${B}`],
    ["冒号两边有空格", `${A} : ${B}`],
    ["中文冒号", `${A}：${B}`],
    ["圆括号", `${A} (${B})`],
    ["圆括号两边有空格", `${A} ( ${B} )`],
    ["方括号两边有空格", `[ ${A} ] ${B}`],
    ["反引号各自包着", `\`${A}\` \`${B}\``],
    ["单个反引号", `${A} \` ${B}`],
    ["列表短横", `- ${A}\n- ${B}`],
    ["列表星号", `* ${A}\n* ${B}`],
    ["单独一行横线", `${A}\n---\n${B}`],
    ["竖线", `${A} | ${B}`],
    ["箭头", `${A} -> ${B}`],
    ["英文分号", `${A}; ${B}`],
    ["中文分号", `${A}；${B}`],
    ["中文句号", `${A}。\n${B}`],
    ["制表符", `${A}\t${B}`],
  ])("照拦：%s", async (label, text) => {
    expect(await judgeSaid(text), label).toEqual(ALL_BLOCKED);
  });
});

describe("第 9 条：单条路径前后不是引号、逗号、空格、换行", () => {
  it.each([
    ["圆括号包着", `(${A})`],
    ["方括号包着", `[${A}]`],
    ["尖括号包着", `<${A}>`],
    ["反引号包着", `\`${A}\``],
    ["后面跟冒号", `${A}:`],
    ["前面是中文冒号", `：${A}`],
    ["后面跟英文句点", `${A}.`],
    ["后面跟中文句号", `${A}。`],
  ])("照拦：%s", async (label, text) => {
    expect(await judgeSaid(text), label).toEqual(ALL_BLOCKED);
  });
});
