// 验收测试：Claude 一启动就停在框上时，起负责人、起调度、起成员各该怎样。
// 标准：报错和日志只写哪一类框、哪一步没成、终端地址和状态、下一步怎么办，不带屏幕上的字和本机路径；
// 确认过的写进命令输出和日志，在 git worktree 里起的写明信任的是整个仓库，碰到主目录的一律不确认。
// 黑盒：真后台 + 假 herdr-core，只经 HTTP 起人，看按了哪些键、发了什么话、回了什么、日志写了什么、剩下什么。
// 画面照真起一次抓下来的画，见 claude-startup-dialogs-test-fixture.ts。
import { homedir } from "node:os";
import { parseJson } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { addDirectoryDialog, apiKeyDialog, trustDialog, type Dialog, type TrustDialogOptions } from "./claude-startup-dialogs-test-fixture.ts";
import { call, runCleanups } from "./work-groups-805-test-fixture.ts";
import {
  DISPATCH_ROUTE, FOREIGN_REPO, LEAD_ROUTE, MEMBER_ROUTE, PROMPT, REMOTE_HOME, REMOTE_LEAD_ROUTE, REPO, SECOND_CLONE,
  bootClaude, createTrustHarness, launchedRole, leftoversOf, readLogs, type AnyRoute, type TrustHarness,
} from "./work-groups-first-trust-test-fixture.ts";
import { runTimed } from "./work-groups-spawn-delivery-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runCleanups();
});

const CWD = "/srv/orca/worktrees/wk-trust";
const LEAD_AND_DISPATCH = [LEAD_ROUTE, DISPATCH_ROUTE] as const;
const ROUTES = [LEAD_ROUTE, DISPATCH_ROUTE, MEMBER_ROUTE] as const;
const NAMES = { lead: "起负责人", dispatcher: "起调度", worker: "起成员" } as const;

/** 屏幕上才有的几样记号：旧输出、邮箱、几种样子的密钥。拼出来写，免得被当成真密钥拦下。 */
const FAKE_KEYS = [["sk", "ant", "api03", "Zq7".repeat(12)].join("-"), ["ghp", "Ab3".repeat(12)].join("_"), `Bearer ${"Yt5".repeat(12)}`];
const SCREEN_ONLY = ["OLD-OUTPUT-MARK", "someone@example.invalid", ...FAKE_KEYS];
const DIALOG_WORDS = ["No, exit", "Yes, I trust", "Files here can run", "enter to confirm", "start without it", "ANTHROPIC_API_KEY"];
const ABOVE = SCREEN_ONLY.map((mark) => ` ${mark}`);
const TRUST = /trust/iu;
const WHOLE_REPOSITORY =
  /(?:whole|entire|full)[_ -]repo(?:sitory)?|"(?:trustConfirmed|confirmed|scope)"\s*:\s*"repository"|trust\w*[^"]*this repository\b|repo(?:sitory)?[^"]*(?:all|every|any)[_ -]*(?:worktree|checkout)/iu;
const OLD_WORKTREE_NEVER_CONFIRMED =
  /is not confirmed automatically|(?:git worktree|whole repository)[^"]*never confirmed automatically/iu;
const VAGUE_UNAVAILABLE = /^(?:BACKEND_UNAVAILABLE|Backend service is currently unavailable\.?)$/iu;

interface Attempt {
  readonly h: TrustHarness;
  readonly server: RunningServer;
  readonly route: AnyRoute;
  readonly res: ApiResult;
  readonly groupsBefore: string;
}

interface AttemptOptions {
  readonly cwd?: string;
  /** 派单里写的主仓库。 */
  readonly repoPath?: string;
  readonly before?: (h: TrustHarness) => void;
}

async function attempt(route: AnyRoute, dialog: Dialog | null, options: AttemptOptions = {}): Promise<Attempt> {
  const h = await createTrustHarness();
  const server = await bootClaude(h);
  const start = await route.prepare(server, options.cwd ?? CWD, options.repoPath);
  const groupsBefore = (await call(server, "GET", "/work-groups")).text;
  h.dialogs.dialog = dialog;
  options.before?.(h);
  return { h, server, route, res: await runTimed(h, start), groupsBefore };
}

const localId = (address: string): string => address.slice(address.lastIndexOf("/") + 1);
const errorMessageOf = (res: ApiResult): string => parseJson(res.text, z.looseObject({ message: z.string() })).message;
const homeOf = (route: AnyRoute): string => (route === MEMBER_ROUTE ? REMOTE_HOME : homedir());

/** 日志里既提到这个终端、又提到指定框种类的那几行。 */
function logLinesAbout({ h, route }: Attempt, kind: RegExp): readonly string[] {
  const terminal = new RegExp(String.raw`\b${localId(launchedRole(h, route).address)}\b`, "u");
  return readLogs(h).split("\n").filter((line) => terminal.test(line) && kind.test(line));
}

function expectConfirmedOnce(run: Attempt): void {
  const { h, route, res } = run;
  expect(res.status, `${NAMES[route.role]}应起成：${res.text.slice(0, 400)}`).toBe(200);
  const { address } = launchedRole(h, route);
  expect(h.dialogs.consents, "只确认一次").toEqual([address]);
  expect(h.dialogs.consentedDialogs, "按下同意键那一刻屏上确实是那个信任框").toHaveLength(1);
  expect(h.dialogs.presses.at(-1), "确认之后不再按任何键").toEqual({ address, key: "enter" });
  expect(h.dialogs.textsIntoDialog, "框还在时不发话").toEqual([]);
  const texts = h.core.sendsTo(address).map((send) => send.text);
  expect(texts, "第一句话恰好送到一次").toHaveLength(1);
  expect(texts[0]).toContain(PROMPT);
  expect(h.delivery.attempts.map((a) => a.state), "能收字了才发").toEqual(["idle"]);
  expect(res.text, "确认过信任框写进命令输出").toMatch(TRUST);
  expect(logLinesAbout(run, TRUST), "确认过信任框写进日志").not.toEqual([]);
}

const NOT_DONE = /(?:\bnot\b|n't|never|cannot|fail\w*)[^"]*(?:deliver|sent|send|start|launch|confirm)/iu;
const BY_HAND = /by hand|manual|yourself/iu;
const RETRY = /retry|try again|re-?run|\bagain\b/iu;
const MISMATCH = /mismatch|(?:\bnot\b|n't|different|another|other)[^"]*(?:match|same|director|folder|repo|project)|(?:director|folder|repo|project)[^"]*(?:\bnot\b|n't|differ|mismatch)/iu;

/** 报错和日志：该有的几样都有，不回笼统那句，屏幕上的字、密钥、本机路径一样没有。 */
function expectExplained(run: Attempt, kind: RegExp): void {
  const { h, route, res } = run;
  expect(res.status, `应报错：${res.text.slice(0, 400)}`).toBeGreaterThanOrEqual(400);
  const message = errorMessageOf(res);
  expect(message, "不能换回笼统那句后台连不上").not.toMatch(VAGUE_UNAVAILABLE);
  expect(message, "写明停在哪一类框").toMatch(kind);
  expect(message, "写明哪一步没成").toMatch(NOT_DONE);
  expect(message, "写明终端地址").toMatch(new RegExp(String.raw`\b${localId(launchedRole(h, route).address)}\b`, "u"));
  expect(message, "写明终端当时的状态").toMatch(/blocked|unreported|unknown|no status|not report/iu);
  expect(message, "终端已经撤掉：下一步是在同一个目录里手工起一次").toMatch(BY_HAND);
  expect(message, "写明答完再重试").toMatch(RETRY);
  expect(logLinesAbout(run, kind), "日志里也写明真正的原因").not.toEqual([]);
  const said = { 报错: res.text, 日志: readLogs(h) };
  for (const [where, text] of Object.entries(said)) {
    expect([...SCREEN_ONLY, ...DIALOG_WORDS].filter((mark) => text.includes(mark)), `${where}里不带屏幕上的字`).toEqual([]);
    expect(text, `${where}里不带本机路径`).not.toMatch(/\/srv\/(?:orca|data)/u);
  }
}

async function expectCleaned({ h, server, route, groupsBefore }: Attempt): Promise<void> {
  expect([...h.dialogs.textsIntoDialog, ...h.core.sendsTo(launchedRole(h, route).address)], "没发过话").toEqual([]);
  expect(await leftoversOf(h, server, route), "终端（连带占着的账号）、名额、角色目录与工作目录、凭证、工作组都撤干净")
    .toEqual({ terminals: [], slots: [], files: [], tokenStatus: 401, groups: groupsBefore });
}

const trustAt = (directory: string, rest: Partial<TrustDialogOptions> = {}): Dialog => trustDialog({ directory, above: ABOVE, ...rest });
const worktreeDialog = (directory: string, openedFrom: string, rest: Partial<TrustDialogOptions> = {}): Dialog =>
  trustAt(directory, { openedFrom, scope: "repository", ...rest });

// 不管什么输入都该成立的性质：
// 只要程序按下了同意键，按下的那一刻屏上一定是已认出的信任框、不碰主目录，且直接起时屏上目录正是这次要起的真实目录，
// 在 git worktree 里起时 Opened from 正是这次要起的真实目录、第一行正是 git 查出的实际主仓库、该主仓库按产品办法认出来正是本组项目；
// 差任何一样，一个键都不按，撤干净，不泄屏幕字和本机路径。
describe("性质：只要按了同意键，屏上目录与 worktree 三样必全对且不碰主目录；差任何一样一个键都不按", () => {
  interface ConfirmSample {
    readonly label: string;
    readonly route: AnyRoute;
    readonly isWorktree: boolean;
    readonly dialog: Dialog;
    readonly options?: AttemptOptions;
  }

  const confirmSamples: readonly ConfirmSample[] = [
    { label: "标准 1：起成员直接起，屏上目录正是这次要起的", route: MEMBER_ROUTE, isWorktree: false, dialog: trustAt(CWD) },
    { label: "标准 3：起负责人直接起，屏上目录正是这次要起的，命令输出也写明确认过", route: LEAD_ROUTE, isWorktree: false, dialog: trustAt(CWD) },
    ...ROUTES.map((route): ConfirmSample => ({
      label: `标准 2：${NAMES[route.role]}在 git worktree 里起，三样都对且不是主目录`,
      route, isWorktree: true, dialog: worktreeDialog(REPO, CWD),
    })),
    { label: "起负责人到开发设备，在 git worktree 里起，三样都对且不是主目录", route: REMOTE_LEAD_ROUTE, isWorktree: true, dialog: worktreeDialog(REPO, CWD) },
  ];

  for (const sample of confirmSamples) it(`正例样本（${sample.label}）：按同意时屏上正是该框，只确认一次，写明范围`, async () => {
    const run = await attempt(sample.route, sample.dialog, sample.options);
    expectConfirmedOnce(run);
    expect(run.h.dialogs.consentedDialogs, "按下同意那一刻屏上正是核对过的那个信任框").toEqual([sample.dialog]);
    expect(WHOLE_REPOSITORY.test(run.res.text), "命令输出是否写明整个仓库").toBe(sample.isWorktree);
    expect(logLinesAbout(run, WHOLE_REPOSITORY).length > 0, "日志是否写明整个仓库").toBe(sample.isWorktree);
    expect(`${run.res.text}${readLogs(run.h)}`, "不带本机路径").not.toMatch(/\/srv\/(?:orca|data)/u);
  });

  interface RefuseSample {
    readonly label: string;
    readonly route: AnyRoute;
    readonly kind: RegExp;
    readonly dialog: Dialog;
    readonly checkNotAutoDisabled?: boolean;
    readonly hiddenPath?: string;
    readonly options?: AttemptOptions;
  }

  const refuseSamples: readonly RefuseSample[] = [
    { label: "标准 1（埋错：不核目录）：起成员直接起，屏上是另一个目录", route: MEMBER_ROUTE, kind: TRUST, dialog: trustAt(`${CWD}-2`) },
    ...ROUTES.flatMap((route): readonly RefuseSample[] => {
      const home = homeOf(route);
      return [
        {
          label: `标准 2（埋错：漏核 Opened from）：${NAMES[route.role]}主仓库与项目都对，Opened from 不对`,
          route, kind: TRUST, dialog: worktreeDialog(REPO, `${CWD}-2`), checkNotAutoDisabled: true,
        },
        {
          label: `标准 2（埋错：漏核实际主仓库 / 看派单文字）：${NAMES[route.role]}第一行与派单都是同项目另一克隆，非 git 实际主仓库`,
          route, kind: TRUST, dialog: worktreeDialog(SECOND_CLONE, CWD), checkNotAutoDisabled: true, options: { repoPath: SECOND_CLONE },
        },
        {
          label: `标准 2（埋错：漏核项目）：${NAMES[route.role]}Opened from 与 git 主仓库都对，但该仓库属别的项目`,
          route, kind: TRUST, dialog: worktreeDialog(FOREIGN_REPO, CWD), checkNotAutoDisabled: true,
          options: { repoPath: FOREIGN_REPO, before: ({ dialogs }) => { dialogs.mainRepo = FOREIGN_REPO; } },
        },
        {
          label: `标准 5：${NAMES[route.role]}在 git worktree 里三样都对，但主仓库就是主目录`,
          route, kind: TRUST, dialog: worktreeDialog(home, CWD), hiddenPath: home,
          options: { repoPath: home, before: ({ dialogs }) => { dialogs.mainRepo = home; } },
        },
      ];
    }),
  ];

  for (const sample of refuseSamples) it(`反例样本（${sample.label}）：一个键都不按，撤干净，不泄路径与屏幕字`, async () => {
    const run = await attempt(sample.route, sample.dialog, sample.options);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    expect(run.h.dialogs.consentedDialogs, "没有确认过任何框").toEqual([]);
    expectExplained(run, sample.kind);
    const combined = `${run.res.text}\n${logLinesAbout(run, TRUST).join("\n")}`;
    expect(sample.checkNotAutoDisabled === true && OLD_WORKTREE_NEVER_CONFIRMED.test(combined), "标准 4：不再写 worktree 一律不自动确认").toBe(false);
    expect(sample.hiddenPath !== undefined && combined.includes(sample.hiddenPath), "不泄主目录路径").toBe(false);
    await expectCleaned(run);
  });
});

describe("停在信任框上，屏上的目录正是这次要起的", () => {
  for (const route of ROUTES) it(`${NAMES[route.role]}（标准 1、标准 3）：只确认一次，起成，第一句话恰好送到一次，命令输出和日志都写明确认过`, async () => {
    const run = await attempt(route, trustAt(CWD));
    expectConfirmedOnce(run);
    expect(run.res.text, "单目录确认不说信任了整个仓库").not.toMatch(WHOLE_REPOSITORY);
    expect(readLogs(run.h), "日志里不带本机路径").not.toContain(CWD);
    expect(SCREEN_ONLY.filter((mark) => `${run.res.text}${readLogs(run.h)}`.includes(mark)), "也不带屏幕上的字").toEqual([]);
  });

  it("起调度：命令输出里也写明确认过", async () => {
    const run = await attempt(DISPATCH_ROUTE, trustAt(CWD));
    expect(run.res.status, run.res.text.slice(0, 400)).toBe(200);
    expect(run.res.text).toMatch(TRUST);
  });

  for (const route of ROUTES) it(`${NAMES[route.role]}（标准 1、标准 3 对照）：没停在框上时一个键都不按，命令输出和日志都不谎报确认过`, async () => {
    const run = await attempt(route, null);
    expect(run.res.status, run.res.text.slice(0, 400)).toBe(200);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    expect(run.res.text, "没确认过就不在命令输出写确认过").not.toMatch(TRUST);
    expect(logLinesAbout(run, TRUST), "没确认过就不记确认日志").toEqual([]);
  });

  for (const route of [LEAD_ROUTE, MEMBER_ROUTE] as const) {
    it(`${NAMES[route.role]}（标准 1）：窄屏把目录从字中间断成几行，认得出是同一个`, async () => {
      const cwd = `/srv/orca/worktrees/${"a-very-long-directory-name-".repeat(4)}end`;
      const run = await attempt(route, trustAt(cwd, { columns: 60 }), { cwd });
      expect(run.h.dialogs.consents, "只确认一次").toHaveLength(1);
      expectConfirmedOnce(run);
    });

    it(`${NAMES[route.role]}（标准 1）：给的目录是软链接，屏上是真实位置，认得出是同一个`, async () => {
      const real = "/srv/data/worktrees/wk-trust";
      const run = await attempt(route, trustAt(real), { before: (h) => { h.dialogs.links.set(CWD, real); } });
      expect(run.h.dialogs.consents, "只确认一次").toHaveLength(1);
      expectConfirmedOnce(run);
    });

    it(`${NAMES[route.role]}（标准 1、埋错防起完就发）：确认之后它还要忙 8 秒才能收字，等到能收字才发`, async () => {
      const run = await attempt(route, trustAt(CWD), {
        before: (h) => { h.delivery.plan = [{ afterMs: 0, state: "working" }, { afterMs: 8_000, state: "idle" }]; },
      });
      expectConfirmedOnce(run);
      expect(run.h.delivery.attempts[0]?.atMs ?? -1).toBeGreaterThanOrEqual(8_000);
    });

    it(`${NAMES[route.role]}（标准 1）：按了同意框却不走，不再按第二次；撤干净，如实报`, async () => {
      const run = await attempt(route, trustAt(CWD), { before: (h) => { h.dialogs.stuck = true; } });
      expect(run.h.dialogs.consents, "同意只按一次").toHaveLength(1);
      expectExplained(run, TRUST);
      await expectCleaned(run);
    });
  }
});

describe("停在信任框上，屏上的目录不是这次要起的", () => {
  const wrapsAfterCwd = `/srv/orca/worktrees/${"b".repeat(56 - "/srv/orca/worktrees/".length)}`;
  const spaced = "/srv/orca/work trees/with some more words/in the path so it wraps/repo-1";
  const cases: readonly { readonly name: string; readonly cwd?: string; readonly dialog: Dialog }[] = [
    { name: "完全是另一个", dialog: trustAt("/srv/orca/worktrees/other") },
    { name: "多出一截", dialog: trustAt(`${CWD}-2`) },
    { name: "少一截", dialog: trustAt(CWD.slice(0, -2)) },
    { name: "是它的上级", dialog: trustAt("/srv/orca/worktrees") },
    { name: "是它的下级", dialog: trustAt(`${CWD}/apps`) },
    { name: "折行后头一行正好等于这次的目录，后面还有一截", cwd: wrapsAfterCwd, dialog: trustAt(`${wrapsAfterCwd}-old-copy`, { columns: 60 }) },
    { name: "这次的目录只出现在框上面的旧输出里", dialog: trustAt("/srv/orca/worktrees/other", { above: [...ABOVE, ` ${CWD}`] }) },
    { name: "目录名带空格又折了行，断开处有没有空格看不准", cwd: spaced, dialog: trustAt(spaced, { columns: 60 }) },
    { name: "目录对，但同意的范围还带上整个主目录", dialog: trustAt(CWD, { scope: "repository and home" }) },
    { name: "目录对，标题也是平常那句，但屏上说这是主目录", dialog: trustAt(CWD, { isHome: true }) },
  ];
  for (const c of cases) it(`起负责人：${c.name}——一个键都不按，撤干净，报错写明对不上`, async () => {
    const run = await attempt(LEAD_ROUTE, c.dialog, c.cwd !== undefined ? { cwd: c.cwd } : {});
    expectExplained(run, TRUST);
    expect(run.res.text, "目录看得准的，写明屏上的目录对不上").toMatch(c.name.startsWith("目录") ? TRUST : MISMATCH);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  });

  // 在子目录里起，屏上只写仓库根、没有 Opened from 那一行：看不出是从哪儿起的，一律不确认。
  for (const route of ROUTES) for (const [where, root] of [["仓库", REPO], ["git 分出来的工作目录", CWD]] as const) {
    it(`${NAMES[route.role]}（标准 1）：在${where}的子目录里起，屏上只写它的根目录——一个键都不按，撤干净，下一步写从仓库根起或手工确认一次`, async () => {
      const run = await attempt(route, trustAt(root, { scope: "repository" }), { cwd: `${root}/apps/server` });
      expectExplained(run, TRUST);
      expect(run.res.text, "写明屏上的目录对不上").toMatch(MISMATCH);
      expect(run.res.text, "下一步：从仓库根起").toMatch(/\broot\b|top[- ]level/iu);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });
  }

  it("起调度：屏上是另一个目录——一个键都不按，撤干净，报错写明对不上", async () => {
    const run = await attempt(DISPATCH_ROUTE, trustAt(`${CWD}-2`));
    expectExplained(run, TRUST);
    expect(run.res.text, "写明屏上的目录对不上").toMatch(MISMATCH);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  });

  const memberMismatchCases: readonly { readonly name: string; readonly cwd?: string; readonly expectsMismatch: boolean; readonly dialog: Dialog }[] = [
    { name: "完全是另一个", expectsMismatch: true, dialog: trustAt(`${CWD}-2`) },
    { name: "是它的上级", expectsMismatch: true, dialog: trustAt("/srv/orca/worktrees") },
    { name: "是它的下级", expectsMismatch: true, dialog: trustAt(`${CWD}/apps`) },
    { name: "目录名带空格又折了行，断开处有没有空格看不准", cwd: spaced, expectsMismatch: false, dialog: trustAt(spaced, { columns: 60 }) },
    { name: "目录对，但同意的范围还带上整个主目录", expectsMismatch: false, dialog: trustAt(CWD, { scope: "repository and home" }) },
    { name: "目录对，但屏上说这是主目录", expectsMismatch: false, dialog: trustAt(CWD, { isHome: true }) },
  ];
  for (const c of memberMismatchCases) it(`起成员（标准 1、标准 5）：${c.name}——一个键都不按，撤干净，如实报`, async () => {
    const run = await attempt(MEMBER_ROUTE, c.dialog, c.cwd !== undefined ? { cwd: c.cwd } : {});
    expectExplained(run, TRUST);
    expect(run.res.text).toMatch(c.expectsMismatch ? MISMATCH : TRUST);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  });
});

// 三样都对才确认：Opened from 正是这次的目录；第一行正是这个目录实际所属的主仓库（直接问 git，不看派单文字）；
// 那个仓库按产品现成的办法认出来正是本组的项目。认不出、问 git 出错、差任何一样都不确认。
describe("在 git 分出来的工作目录里起：屏上是主仓库，多一行 Opened from（标准 2、标准 4）", () => {
  for (const route of ROUTES) it(`${NAMES[route.role]}（标准 2、标准 3）：三样都对，只确认一次，起成；命令输出和日志都写明信任的是整个仓库`, async () => {
    const run = await attempt(route, worktreeDialog(REPO, CWD));
    expectConfirmedOnce(run);
    expect(run.res.text, "命令输出写明信任的是整个仓库").toMatch(WHOLE_REPOSITORY);
    expect(logLinesAbout(run, WHOLE_REPOSITORY), "日志写明信任的是整个仓库").not.toEqual([]);
  });

  it("起成员（标准 1、标准 2）：派单给的工作目录是软链接，屏上是真实位置，照样认得出并写明信任整个仓库", async () => {
    const real = "/srv/data/worktrees/wk-trust";
    const run = await attempt(MEMBER_ROUTE, worktreeDialog(REPO, real), { before: (h) => { h.dialogs.links.set(CWD, real); } });
    expectConfirmedOnce(run);
    expect(run.res.text, "命令输出写明信任的是整个仓库").toMatch(WHOLE_REPOSITORY);
    expect(logLinesAbout(run, WHOLE_REPOSITORY), "日志写明信任的是整个仓库").not.toEqual([]);
  });

  it("起负责人（标准 2）：主仓库路径是软链接，屏上是真实主仓库位置，git 与项目都对得上——确认一次并写明信任整个仓库", async () => {
    const realRepo = "/srv/data/repos/repo";
    const run = await attempt(LEAD_ROUTE, worktreeDialog(realRepo, CWD), { before: (h) => { h.dialogs.links.set(REPO, realRepo); } });
    expectConfirmedOnce(run);
    expect(run.res.text, "命令输出写明信任的是整个仓库").toMatch(WHOLE_REPOSITORY);
  });

  for (const route of ROUTES) {
    const subdirectory = `${CWD}/apps/server`;
    it(`${NAMES[route.role]}（标准 2）：在工作目录的子目录里起，Opened from 正是这个子目录——三样都对，只确认一次，起成`, async () => {
      const run = await attempt(route, worktreeDialog(REPO, subdirectory), { cwd: subdirectory });
      expectConfirmedOnce(run);
      expect(run.res.text).toMatch(WHOLE_REPOSITORY);
    });

    it(`${NAMES[route.role]}（标准 2、标准 4）：在工作目录的子目录里起，Opened from 写的却是工作目录的根——一个键都不按，撤干净，报错写明对不上`, async () => {
      const run = await attempt(route, worktreeDialog(REPO, CWD), { cwd: subdirectory });
      expectExplained(run, TRUST);
      expect(run.res.text, "写明屏上的目录对不上").toMatch(MISMATCH);
      expect(run.res.text, "标准 4：不再写 worktree 一律不自动确认").not.toMatch(OLD_WORKTREE_NEVER_CONFIRMED);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });
  }

  const wrongCases: readonly ({ readonly name: string; readonly expectsMismatch: boolean; readonly dialog: Dialog } & AttemptOptions)[] = [
    { name: "主仓库对、Opened from 是另一个目录", expectsMismatch: true, dialog: worktreeDialog(REPO, `${CWD}-2`) },
    { name: "主仓库对、Opened from 写成这次目录的下级", expectsMismatch: true, dialog: worktreeDialog(REPO, `${CWD}/apps`) },
    { name: "Opened from 对、第一行是另一个主仓库", expectsMismatch: true, dialog: worktreeDialog("/srv/orca/repos/other", CWD) },
    {
      name: "第一行与派单都是同项目的另一份克隆，不是问 git 查出的实际主仓库",
      expectsMismatch: true, dialog: worktreeDialog(SECOND_CLONE, CWD), repoPath: SECOND_CLONE,
    },
    {
      name: "问 git 出错，不知道实际属于哪个主仓库",
      expectsMismatch: false, dialog: worktreeDialog(REPO, CWD), before: (h) => { h.dialogs.mainRepo = null; },
    },
    {
      name: "产品认不出主仓库是哪个项目（other）",
      expectsMismatch: false, dialog: worktreeDialog(REPO, CWD), before: (h) => { h.dialogs.projectResolution = "other"; },
    },
    {
      name: "产品还在查主仓库归哪个项目、没认出来（resolving）",
      expectsMismatch: false, dialog: worktreeDialog(REPO, CWD), before: (h) => { h.dialogs.projectResolution = "resolving"; },
    },
    {
      name: "第一行跟 git 查出的主仓库与派单都一样，但产品认出来是别的项目",
      expectsMismatch: true, dialog: worktreeDialog(FOREIGN_REPO, CWD), repoPath: FOREIGN_REPO,
      before: (h) => { h.dialogs.mainRepo = FOREIGN_REPO; },
    },
    {
      name: "三样都对，但框的范围还带上主目录（repository and home）",
      expectsMismatch: false, dialog: worktreeDialog(REPO, CWD, { scope: "repository and home" }),
    },
  ];
  for (const { name, expectsMismatch, dialog, ...options } of wrongCases) {
    it(`起成员（标准 1、标准 2、标准 4）：${name}——一个键都不按，撤干净，如实报`, async () => {
      const run = await attempt(MEMBER_ROUTE, dialog, options);
      expectExplained(run, TRUST);
      expect(run.res.text).toMatch(expectsMismatch ? MISMATCH : TRUST);
      expect(run.res.text, "标准 4：不再写 worktree 一律不自动确认").not.toMatch(OLD_WORKTREE_NEVER_CONFIRMED);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });
  }

  for (const route of LEAD_AND_DISPATCH) {
    it(`${NAMES[route.role]}（标准 2、标准 4）：问 git 出错时一个键都不按，撤干净，不再写 worktree 一律不自动确认`, async () => {
      const run = await attempt(route, worktreeDialog(REPO, CWD), { before: (h) => { h.dialogs.mainRepo = null; } });
      expectExplained(run, TRUST);
      expect(run.res.text).not.toMatch(OLD_WORKTREE_NEVER_CONFIRMED);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });

    it(`${NAMES[route.role]}（标准 2、标准 4）：产品认不出主仓库项目时一个键都不按，撤干净，不再写 worktree 一律不自动确认`, async () => {
      const run = await attempt(route, worktreeDialog(REPO, CWD), { before: (h) => { h.dialogs.projectResolution = "other"; } });
      expectExplained(run, TRUST);
      expect(run.res.text).not.toMatch(OLD_WORKTREE_NEVER_CONFIRMED);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });
  }
});

// 旧版的框在主目录里起时屏上未必写明是主目录，所以不能只靠屏上那句，要另外核一遍。
describe("信任的会是整个主目录，屏上却没写明（标准 5）", () => {
  const said = (run: Attempt): string => `${run.res.text}${logLinesAbout(run, TRUST).join("")}`;
  async function expectHomeRefused(run: Attempt): Promise<void> {
    expectExplained(run, TRUST);
    expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
    await expectCleaned(run);
  }

  for (const route of LEAD_AND_DISPATCH) it(`${NAMES[route.role]}：这次要起的目录就是主目录——一个键都不按，撤干净`, async () => {
    const run = await attempt(route, trustAt(homedir()), { cwd: homedir() });
    expect(said(run), "不带主目录的路径").not.toContain(homedir());
    await expectHomeRefused(run);
  });

  it("起成员（标准 1、标准 5）：这次要起的目录就是远端电脑的主目录——一个键都不按，撤干净", async () => {
    const run = await attempt(MEMBER_ROUTE, trustAt(REMOTE_HOME), { cwd: REMOTE_HOME });
    expect(said(run), "不带远端主目录的路径").not.toContain(REMOTE_HOME);
    await expectHomeRefused(run);
  });

  it("起负责人：给的目录是软链接，真实位置就是主目录——一个键都不按，撤干净", async () => {
    const run = await attempt(LEAD_ROUTE, trustAt(homedir()), { before: (h) => { h.dialogs.links.set(CWD, homedir()); } });
    expect(said(run), "不带主目录的路径").not.toContain(homedir());
    await expectHomeRefused(run);
  });

  it("起成员（标准 1、标准 5）：给的目录是软链接，真实位置就是远端主目录——一个键都不按，撤干净", async () => {
    const run = await attempt(MEMBER_ROUTE, trustAt(REMOTE_HOME), { before: (h) => { h.dialogs.links.set(CWD, REMOTE_HOME); } });
    expect(said(run), "不带远端主目录的路径").not.toContain(REMOTE_HOME);
    await expectHomeRefused(run);
  });

  for (const home of [REMOTE_HOME, "/home/linked"] as const) {
    it(`起成员（标准 2、标准 5）：三样都对，但主仓库就是远端主目录${home === "/home/linked" ? "（主目录写的是软链接）" : ""}——一个键都不按，撤干净`, async () => {
      const run = await attempt(MEMBER_ROUTE, worktreeDialog(REMOTE_HOME, CWD), {
        repoPath: REMOTE_HOME,
        before: ({ dialogs }) => {
          dialogs.mainRepo = REMOTE_HOME;
          dialogs.remoteHome = home;
          dialogs.links.set("/home/linked", REMOTE_HOME);
        },
      });
      expect(said(run), "不带远端主目录的路径").not.toContain(REMOTE_HOME);
      await expectHomeRefused(run);
    });
  }
});

describe("停在别的框上", () => {
  const ADD_DIRECTORY = /add\w*[ -](?:an? )?(?:new |extra |another )?(?:director|folder)|(?:director|folder)\w*[ -]add/iu;
  const ANY_KIND = /unrecogni[sz]ed|unknown|not recogni[sz]e|log ?in|sign ?in/iu;
  for (const route of ROUTES) {
    it(`${NAMES[route.role]}（标准 1）：停在加目录的框上——一个键都不按，撤干净，报错写明是哪一类框`, async () => {
      const run = await attempt(route, addDirectoryDialog(CWD, ABOVE));
      expectExplained(run, ADD_DIRECTORY);
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });

    it(`${NAMES[route.role]}（标准 1）：停在不认识的框上，屏上有密钥——一个键都不按，撤干净，屏上的字和密钥都不带出来`, async () => {
      const run = await attempt(route, apiKeyDialog(["sk", "ant", "...789", "abcdefghijklmnop"].join("-"), ABOVE));
      expectExplained(run, ANY_KIND);
      expect(`${run.res.text}${readLogs(run.h)}`, "屏上露出来的那截密钥也不带").not.toContain("abcdefghijklmnop");
      expect(run.h.dialogs.presses, "一个键都不按").toEqual([]);
      await expectCleaned(run);
    });
  }

  for (const route of [LEAD_ROUTE, MEMBER_ROUTE] as const) {
    it(`${NAMES[route.role]}（标准 1）：终端没撤成、还留着的，报错改说到那个终端上看`, async () => {
      const run = await attempt(route, trustAt(`${CWD}-2`), {
        before: ({ spawn }) => {
          spawn.dispatch.killTerminal = () => Promise.reject(new Error("kill refused"));
          spawn.dispatch.removeTerminal = () => Promise.reject(new Error("kill refused"));
        },
      });
      const id = localId(launchedRole(run.h, route).address);
      expect(run.res.text).toMatch(new RegExp(String.raw`(?:look|check|attach|open|answer|go to|see|stop)[^"]*\b${id}\b|\b${id}\b[^"]*(?:look|check|attach|open|answer|go to|see)`, "iu"));
      expect(run.res.text, "终端还在，不叫人另外手工起一次").not.toMatch(BY_HAND);
      expect(run.res.text, "不带异常原文").not.toContain("kill refused");
    });
  }
});
