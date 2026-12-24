// 验收测试：起旁活（工单「起旁活用不了」）。名字 herdr-core 收得下；等能收字了才送任务，送到了才算成；
// 信任框对得上才确认；m1 就是主控机；没起成、没送到、停在框上都不回成功，撤干净，写明真正的原因。
// 黑盒：真后台 + 假 herdr-core，只经 HTTP 起旁活，看按了哪些键、发了什么话、回了什么、日志写了什么、剩下什么。
// 信任框的各种样子在 work-groups-first-trust.test.ts 里已经逐一查过，这里只查起旁活这条路用的是同一套。
import { homedir } from "node:os";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { statusAndCode, type ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { apiKeyDialog, trustDialog, type Dialog, type TrustDialogOptions } from "./claude-startup-dialogs-test-fixture.ts";
import { PROJECT_ID } from "./work-group-api-test-fixture.ts";
import { runCleanups } from "./work-group-server-test-fixture.ts";
import { REPO, readLogs } from "./work-groups-first-trust-test-fixture.ts";
import {
  PROMPT, RAW_MARK, SIDE_CWD, accountToml, bootSide, createSideHarness, launchedSide, sideLeftovers, sideRuns, startSide, type SideHarness,
} from "./work-groups-side-launch-test-fixture.ts";
import { rpcError, stillStarting, type Phase, type SendStep } from "./work-groups-spawn-delivery-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runCleanups();
});

const ALIAS = "cc-side";
const FAKE_KEY = ["sk", "ant", "api03", "Zq7".repeat(12)].join("-");
/** 屏幕上才有的几样记号。 */
const SCREEN_ONLY = ["OLD-OUTPUT-MARK", "someone@example.invalid", FAKE_KEY];
const DIALOG_WORDS = ["No, exit", "Yes, I trust", "Files here can run", "enter to confirm", "ANTHROPIC_API_KEY", "abcdefghijklmnop", "Accessing workspace", "Do you trust the contents"];
const NOT_DONE = /(?:\bnot\b|n't|never|cannot|fail\w*)[^"]*(?:deliver|sent|send|start|launch|confirm)/iu;
const RETRY = /retry|try again|re-?run|\bagain\b/iu;
const BY_HAND = /by hand|manual|yourself/iu;
const ONCE_BY_HAND = /\bonce\b[^".]*(?:by hand|manual|yourself)|(?:by hand|manual\w*|yourself)[^".]*\bonce\b/iu;
const MISMATCH = /mismatch|(?:\bnot\b|n't|different|another|other)[^"]*(?:match|same|director|folder)|(?:director|folder)[^"]*(?:\bnot\b|n't|differ|mismatch)/iu;
const TRUST = /trust/iu;
const CLEAN = { terminals: [], slots: [], files: [] };

interface Attempt {
  readonly h: SideHarness;
  readonly server: RunningServer;
  readonly res: ApiResult;
}

interface AttemptOptions {
  readonly body?: Readonly<Record<string, unknown>>;
  readonly toml?: readonly string[];
  readonly dialogFor?: (cwd: string) => Dialog;
  readonly before?: (h: SideHarness) => void;
}

async function attempt({ body, toml, dialogFor, before }: AttemptOptions = {}): Promise<Attempt> {
  const h = await createSideHarness();
  const server = await bootSide(h, toml);
  h.named.dialogFor = dialogFor ?? null;
  h.delivery.screen = SCREEN_ONLY.join("\n");
  before?.(h);
  return { h, server, res: await startSide(h, server, body) };
}

const localId = (address: string): string => address.slice(address.lastIndexOf("/") + 1);
/** 报错里写给人看的那句。整个回应里另有固定的重试标记，拿它查「下一步怎么办」等于没查。 */
const messageOf = (res: ApiResult): string => parseJson(res.text, z.looseObject({ message: z.string() })).message;
const logLinesAbout = ({ h }: Attempt, kind: RegExp): readonly string[] => {
  const terminal = new RegExp(String.raw`\b${localId(launchedSide(h).address)}\b`, "u");
  return readLogs(h).split("\n").filter((line) => terminal.test(line) && kind.test(line));
};

/** 回了成功，任务也真送到了：恰好一次，连同写到哪、结尾写什么。 */
function expectDelivered({ h, res }: Attempt): void {
  expect(res.status, `应起成：${res.text.slice(0, 400)}`).toBe(200);
  const { address, params } = launchedSide(h);
  const texts = h.core.sendsTo(address).map((send) => send.text);
  expect(texts, "任务恰好送到一次").toHaveLength(1);
  for (const part of [PROMPT, params.labels?.["orca.side.output"], params.labels?.["orca.side.marker"]]) expect(texts[0]).toContain(part);
  expect(h.delivery.attempts.at(-1)?.state, "能收字了才发").toBe("idle");
  expect(h.dialogs.textsIntoDialog, "框还在时不发话").toEqual([]);
}

/** 没起成就不回成功，写明哪一步没成、下一步怎么办；屏幕上的字、异常原文、本机路径一样都不带。 */
function expectExplained(run: Attempt, kind: RegExp): void {
  const { h, res } = run;
  expect(res.status, `不许回成功：${res.text.slice(0, 400)}`).toBeGreaterThanOrEqual(400);
  const message = messageOf(res);
  expect(message, "写明停在哪、哪一步没成").toMatch(kind);
  expect(message, "写明哪一步没成").toMatch(NOT_DONE);
  expect(message, "写明下一步怎么办").toMatch(RETRY);
  const logs = readLogs(h);
  expect(logs.split("\n").filter((line) => kind.test(line) && NOT_DONE.test(line)), "日志里也写明").not.toEqual([]);
  for (const [where, text] of Object.entries({ 报错: res.text, 日志: logs })) {
    expect([...SCREEN_ONLY, ...DIALOG_WORDS, RAW_MARK].filter((mark) => text.includes(mark)), `${where}里不带屏幕上的字和异常原文`).toEqual([]);
    expect(text, `${where}里不带本机路径`).not.toMatch(/\/srv\/|\/tmp\/orca-side/u);
  }
  expect(res.text, "报错里不带数据目录").not.toContain(h.root);
}

describe("终端名：herdr-core 收得下的才起得来", () => {
  for (const role of ["researcher", "side_reviewer", "prototyper"]) it(`默认配置的 ${role} 起得来，任务恰好送到一次`, async () => {
    const run = await attempt({ body: { role, cwd: undefined } });
    expect(run.h.named.refusedNames, "herdr-core 没有拒收名字").toEqual([]);
    expectDelivered(run);
  });

  for (const [kind, displayName] of [["大写", "DeepResearcher"], ["空格", "deep researcher"], ["中文", "研究员"]] as const) {
    it(`使用者把显示名改成带${kind}的，照样起得来；标签里还是这个显示名`, async () => {
      const run = await attempt({ toml: ["[roles.researcher]", `display_name = "${displayName}"`] });
      expect(run.h.named.refusedNames, "herdr-core 没有拒收名字").toEqual([]);
      expectDelivered(run);
      expect(launchedSide(run.h).params.labels?.["orca.name"]).toBe(displayName);
    });
  }

  it("使用者自配的角色编号有 32 个字符，照样起得来", async () => {
    const role = "researcher_".padEnd(32, "x");
    const toml = [
      `[roles.${role}]`, "layer = 1", 'kind = "side"', 'display_name = "Long"', 'summary = "Reads and reports."', 'invocation = "cli"',
      'ai_program = "claude_code"', 'model = "claude-opus-5-5"', "can_spawn_children = false", "must_differ_vendor_from = []",
      "escalate_questions_to_parent = false", 'tool_policy = "read_only"', 'charter = "Read and report."',
    ];
    const run = await attempt({ toml, body: { role } });
    expect(run.h.named.refusedNames, "herdr-core 没有拒收名字").toEqual([]);
    expectDelivered(run);
  });

  it("同一个角色的上一个旁活还在，再起一个不撞名，两个都送到", async () => {
    const run = await attempt();
    expectDelivered(run);
    const second = await startSide(run.h, run.server);
    expect(second.status, second.text.slice(0, 400)).toBe(200);
    const [first, next] = sideRuns(run.h);
    expect(next?.params.name).not.toBe(first?.params.name);
    expect(run.h.core.sendsTo(next?.address ?? "")).toHaveLength(1);
  });

  it("herdr-core 没让起：不回成功，角色目录撤掉，写明是起终端这一步没成，不带异常原文", async () => {
    const run = await attempt({ before: ({ named }) => { named.runError = rpcError("spawn_failed", `${RAW_MARK} ${SIDE_CWD}`); } });
    expect(run.h.spawn.runs, "走到起终端这一步了").toHaveLength(1);
    expectExplained(run, /start|launch/iu);
    expect(await sideLeftovers(run.h, run.server)).toEqual(CLEAN);
  });
});

it("起终端之前就出错：不回成功，写明没起成、下一步怎么办，不带异常原文和本机路径", async () => {
  const run = await attempt({ before: ({ spawn }) => { spawn.client.listTerminals = () => Promise.reject(new Error(`${RAW_MARK} ${SIDE_CWD}`)); } });
  expect(run.res.status, run.res.text).toBeGreaterThanOrEqual(400);
  expect(messageOf(run.res)).toMatch(/fail|\bnot\b|n't|cannot/iu);
  expect(messageOf(run.res)).toMatch(RETRY);
  expect([RAW_MARK, SIDE_CWD].filter((mark) => run.res.text.includes(mark))).toEqual([]);
  expect(run.h.spawn.runs).toEqual([]);
});

const at = (seconds: number, state: Phase["state"]): Phase => ({ afterMs: seconds * 1_000, state });

describe("送任务：等能收字了再送，核实真开始干了才回成功", () => {
  const starting = (plan: readonly Phase[], steps: readonly SendStep[]) => ({ delivery }: SideHarness): void => {
    delivery.plan = plan;
    delivery.sendSteps = [...steps];
  };

  it("先没状态、再在忙，第 8 秒能收字了才发；报 still starting 的再试，任务恰好送到一次", async () => {
    const run = await attempt({ before: starting([at(1, "unreported"), at(3, "working"), at(8, "idle")], [{ error: stillStarting() }]) });
    expectDelivered(run);
    expect(run.h.delivery.attempts[0]?.atMs ?? -1, "没到能收字的样子不发").toBeGreaterThanOrEqual(8_000);
  });

  const failures = [
    { name: "一直没报出能收字，不发", plan: [at(0, "unreported")], steps: [], delivered: 0 },
    { name: "程序自己退出了，不发", plan: [at(3, "exited")], steps: [], delivered: 0 },
    { name: "发话时连接断了，不重发", plan: [at(1, "idle")], steps: [{ error: rpcError("unavailable", `${RAW_MARK} ${SIDE_CWD}`) }], delivered: 0 },
    { name: "字打进去了却一直没开始干，不补发", plan: [at(1, "idle")], steps: [{ started: false }], delivered: 1 },
  ] as const;
  for (const c of failures) it(`${c.name}；不回成功，终端、占着的账号、角色目录都撤干净，写明原因`, async () => {
    const run = await attempt({ before: starting(c.plan, c.steps) });
    const { address } = launchedSide(run.h);
    expect(run.h.core.sendsTo(address)).toHaveLength(c.delivered);
    expectExplained(run, new RegExp(String.raw`\b${address}\b`, "u"));
    expect(await sideLeftovers(run.h, run.server)).toEqual(CLEAN);
  });
});

const trustAt = (directory: string, rest: Partial<TrustDialogOptions> = {}): Dialog =>
  trustDialog({ directory, above: SCREEN_ONLY.map((mark) => ` ${mark}`), ...rest });
/** agy 1.6.3 的信任框；真画面的光标是 >，这里跟别的框一样画成 ❯。光标默认就在「同意」上，随手一个回车就信任了。 */
const agyTrustDialog = (directory: string): Dialog => ({
  head: [
    ...SCREEN_ONLY, "Accessing workspace:", "", directory, "", "Do you trust the contents of this project?", "",
    "Antigravity CLI requires permission to read, edit, and execute files here.",
  ],
  options: ["Yes, I trust this folder", "No, exit"], consent: 0, initialCursor: 0, foot: "  ↑/↓ Navigate · enter Confirm",
  status: { state: "blocked", app: "agy", kind: "permission", msg: "Trust this folder?" },
});

describe("停在信任框上，对得上：只确认一次，任务恰好送到一次，命令输出和日志都写明确认过", () => {
  const real = "/srv/data/scratch/side-task";
  const matching: readonly ({ readonly name: string } & AttemptOptions)[] = [
    { name: "起在指定的目录，不带项目编号", dialogFor: trustAt },
    { name: "不指定目录，起在新建的那个目录", dialogFor: trustAt, body: { cwd: undefined } },
    { name: "起在另一台电脑上", dialogFor: trustAt, body: { machine: "box2" } },
    { name: "指定的目录是软链接，屏上是真实位置", dialogFor: () => trustAt(real), before: ({ dialogs }) => { dialogs.links.set(SIDE_CWD, real); } },
  ];
  for (const { name, ...options } of matching) it(name, async () => {
    const run = await attempt(options);
    expectDelivered(run);
    const { address, params } = launchedSide(run.h);
    expect(run.h.dialogs.consents, "只确认一次").toEqual([address]);
    expect(run.h.dialogs.presses.at(-1), "确认之后不再按任何键").toEqual({ address, key: "enter" });
    expect(run.res.text, "确认过信任框写进命令输出").toMatch(TRUST);
    const told = logLinesAbout(run, TRUST);
    expect(told, "确认过信任框写进日志").not.toEqual([]);
    expect(told.join("\n"), "日志里不带本机路径").not.toContain(params.cwd);
  });
});

describe("停在框上，对不上或不认识：一个键都不按，不回成功，撤干净，如实报", () => {
  const UNKNOWN = /unrecogni[sz]ed|unknown|not recogni[sz]e|log ?in|sign ?in/iu;
  const refused: readonly ({ readonly name: string; readonly kind: RegExp; readonly says?: RegExp } & AttemptOptions)[] = [
    { name: "信任框，屏上是另一个目录", kind: TRUST, says: MISMATCH, dialogFor: (cwd) => trustAt(`${cwd}-2`) },
    { name: "信任框，在仓库的子目录里起，屏上只写仓库根", kind: TRUST, says: MISMATCH, dialogFor: () => trustAt(REPO, { scope: "repository" }), body: { cwd: `${REPO}/docs` } },
    { name: "信任框，要起的目录就是主目录", kind: TRUST, dialogFor: trustAt, body: { cwd: homedir() } },
    { name: "信任框，目录对但屏上说这是主目录", kind: TRUST, dialogFor: (cwd) => trustAt(cwd, { isHome: true }) },
    // 点「是」信任的是整个仓库，这一批见到 Opened from 就不确认；第二批改成三样都对就确认时换掉这一条。
    {
      name: "信任框，git 分出来的工作目录，三样都对也不确认，写明先手工确认一次", kind: TRUST, says: ONCE_BY_HAND,
      dialogFor: (cwd) => trustAt(REPO, { openedFrom: cwd, scope: "repository" }), body: { projectId: PROJECT_ID },
    },
    { name: "agy 角色停在它自己的信任框上，屏上是另一个目录", kind: /trust|permission/iu, dialogFor: (cwd) => agyTrustDialog(`${cwd}-2`), body: { role: "side_reviewer" } },
    {
      name: "不认识的框，屏上有密钥", kind: UNKNOWN,
      dialogFor: () => apiKeyDialog(["sk", "ant", "...789", "abcdefghijklmnop"].join("-"), SCREEN_ONLY.map((mark) => ` ${mark}`)),
    },
  ];
  for (const { name, kind, says = kind, ...options } of refused) it(name, async () => {
    const run = await attempt(options);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    expect([...run.h.dialogs.textsIntoDialog, ...run.h.core.sendsTo(launchedSide(run.h).address)], "没发过话").toEqual([]);
    expectExplained(run, kind);
    expect(messageOf(run.res), "目录看得准的，写明对不上").toMatch(says);
    expect(messageOf(run.res), "终端撤掉了：下一步是在同一个目录里手工起一次").toMatch(BY_HAND);
    expect(logLinesAbout(run, kind), "日志写明是哪个终端").not.toEqual([]);
    expect(await sideLeftovers(run.h, run.server)).toEqual(CLEAN);
  });

  it("停在框上、角色目录又删不掉：停在框上这个原因还在，另写明还有东西没撤掉，终端和占着的账号照样撤掉", async () => {
    const run = await attempt({
      dialogFor: (cwd) => trustAt(`${cwd}-2`),
      before: ({ spawn: { client } }) => {
        const exec = client.execOnMachine.bind(client);
        client.execOnMachine = (params) => params.argv.includes("rm") ? Promise.resolve(fakeHcExecResult({ code: 1, stderr: `${RAW_MARK} ${params.argv.join(" ")}` })) : exec(params);
      },
    });
    expectExplained(run, TRUST);
    expect(messageOf(run.res), "目录对不上这个原因还在").toMatch(MISMATCH);
    expect(messageOf(run.res), "写明还有东西没撤掉").toMatch(/left behind|incomplete|(?:not|n't) (?:be )?(?:removed|deleted|cleaned)|(?:remov|clean)\w*[^.]*fail|fail\w*[^.]*(?:remov|clean)/iu);
    expect(await sideLeftovers(run.h, run.server)).toMatchObject({ terminals: [], slots: [] });
  });

  it("按了同意框却不走：不再按第二次，不回成功，撤干净", async () => {
    const run = await attempt({ dialogFor: trustAt, before: ({ dialogs }) => { dialogs.stuck = true; } });
    expect(run.h.dialogs.consents, "同意只按一次").toHaveLength(1);
    expectExplained(run, TRUST);
    expect(await sideLeftovers(run.h, run.server)).toEqual(CLEAN);
  });
});

describe("账号绑定：m1 就是主控机自己", () => {
  const accountPrefix = async (machineId: string): Promise<readonly string[]> => {
    const { h, res } = await attempt({ toml: accountToml(ALIAS, [machineId]) });
    expect(res.status, `machine_id = "${machineId}"：${res.text.slice(0, 400)}`).toBe(200);
    const { argv } = launchedSide(h).params;
    return argv.slice(0, argv.indexOf("--") + 1);
  };

  it("绑定写 m1 起得成，用的账号跟写主控机编号时一样", async () => {
    const byCode = await accountPrefix("m1");
    expect(byCode, "命令确实套上了账号").not.toEqual([]);
    expect(byCode).toEqual(await accountPrefix("hub-core-id"));
  });

  it("只给别的电脑配了绑定时照样拒，写明是哪个账号短名、哪台电脑没配，不起终端", async () => {
    const { h, server, res } = await attempt({ toml: accountToml(ALIAS, ["box2-core-id"]) });
    expect(statusAndCode(res)).toEqual({ status: 400, code: "INVALID_INPUT" });
    expect(res.text, "写明账号短名").toContain(ALIAS);
    expect(res.text, "写明是主控机没配").toMatch(/\bm1\b/u);
    expect(h.spawn.runs).toEqual([]);
    expect(await sideLeftovers(h, server)).toEqual(CLEAN);
  });
});
