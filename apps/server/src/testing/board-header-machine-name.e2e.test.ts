import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { afterAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { API_PREFIX, startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { startFakeHerdrServer, type FakeHerdrServerHandle, type FakeHerdrTerminalSpec } from "./fake-herdr-server.ts";
import { withBoardTools, type BoardTools } from "./project-other-group-board-test-fixture.ts";
import { ownerHeaders } from "./project-other-group-test-fixture.ts";

// #1106 验收（端到端：后台 + 假的 herdr-core，看板部分用真浏览器）：
// - AC-1：交办人身份读 `GET /api/agents`、`GET /api/questions`，看板所在设备（m1）上的 AI、普通终端、等登录问题都带这台的显示名
//   （没配时是系统电脑名去掉末尾 .local；`config.toml` 的 `[board].machine_name`；`ORCA_MACHINE_NAME` 最优先），别的设备 remote-box 照旧带登记名。
// - AC-2：本机 AI 页头（`conversation-header-meta`）显示本机显示名，remote-box 上的 AI 页头显示 remote-box；改了配置重启后看板跟着变。
// - AC-3：左栏 m1 上的 AI 行、普通终端行没有 `.machine-tag`、看不到本机显示名；remote-box 上的照旧挂 `.machine-tag` 写 remote-box。
// - AC-4：等登录锁住条写本机显示名。AC-5：整页看得到的字里没有 m1/m2 这类内部代号；页头、左栏行、锁住条不说「本机」。
// - 手机 390×844 开 hasTouch 用 tap 打开对话，电脑 1280×800 用鼠标：长设备名省略、页头不折行、不横向溢出、状态还在、输入框字号 ≥16px。
// 系统电脑名：加载任何模块前把 Node 内置 os.hostname() 换成编的「Studio-Desk.local」（不是真机名）并同步到 ESM 导出，跑完换回。
// 测试数据里的 AI 名、项目名、机器名都不含 m1/m2 这类字样。

const FAKE_HOST = vi.hoisted(() => {
  const os = process.getBuiltinModule("node:os");
  const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
  const original = os.hostname;
  Reflect.set(os, "hostname", (): string => "Studio-Desk.local");
  syncBuiltinESMExports();
  return { restore: (): void => { Reflect.set(os, "hostname", original); syncBuiltinESMExports(); } };
});

afterAll(() => { FAKE_HOST.restore(); });

const HOST_LABEL = "Studio-Desk";
const REMOTE = "remote-box";
const CONFIGURED = "studio-desk";
const LONG_NAME = "studio-desk-with-a-really-long-device-name-for-the-phone-header";
const MACHINE_CODE_RE = /\bm[1-9]\d*\b/u;
const DESKTOP = { width: 1280, height: 800 } as const;
const PHONE = { width: 390, height: 844 } as const;
const IDS = { lead: "m1:t1", login: "m1:t2", shell: "m1:t3", remoteAi: "m2:t1", remoteLogin: "m2:t2", remoteShell: "m2:t3" } as const;
const EMPTY_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const POLL = { timeout: 5_000, interval: 50 } as const;

function spec(address: string, name: string, cwd: string, kind: "idle" | "login" | "shell", idx: number): FakeHerdrTerminalSpec {
  const createdMs = Date.parse("2026-12-21T07:00:00.000Z") + idx * 1_000;
  const pid = 7_200 + idx;
  const program = kind === "shell" ? "bash" : "claude";
  const base = { address, name, cwd, argv: [program], pid, createdMs, foreground: { pid, name: program, argv: [program], cwd } };
  if (kind === "shell") return { ...base, turn: 0, reported: false, status: null, statusMs: null };
  const status = kind === "login" ? { state: "blocked" as const, kind: "auth" as const, app: "claude-code" } : { state: "idle" as const, app: "claude-code" };
  return { ...base, turn: 1, reported: true, status, statusMs: createdMs + 20_000 };
}

function terminals(repo: string, boxDir: string): readonly FakeHerdrTerminalSpec[] {
  return [
    spec("t1", "desk-lead", repo, "idle", 0), spec("t2", "desk-login", repo, "login", 1), spec("t3", "desk-shell", repo, "shell", 2),
    spec(`${REMOTE}/t1`, "box-runner", boxDir, "idle", 3), spec(`${REMOTE}/t2`, "box-login", boxDir, "login", 4),
    spec(`${REMOTE}/t3`, "box-shell", boxDir, "shell", 5),
  ];
}

type Boot = (machineName: string | null, extraEnv?: Readonly<Record<string, string>>) => Promise<RunningServer>;

/** Fake herdr-core + one ORCA_HOME; `boot` (re)starts the backend after writing `config.toml` (null = no machine_name). */
async function withStage(body: (stage: { readonly tools: BoardTools; readonly boot: Boot }) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1106-e2e-")));
    const running: RunningServer[] = [];
    let core: FakeHerdrServerHandle | null = null;
    try {
      const [repo, boxDir, orcaHome] = [join(root, "desk-repo"), join(root, "box-disk"), join(root, "orca-home")];
      for (const dir of [repo, boxDir, join(root, "home"), join(orcaHome, "config")]) mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
      core = await startFakeHerdrServer({
        coreInfo: { id: "e2e-1106-core", name: "e2e-1106-core" }, terminals: terminals(repo, boxDir),
        machines: [{ name: REMOTE, id: "remote-box-core-id", session: "remote-box-session", state: "connected" }],
      });
      const env = {
        ORCA_HOME: orcaHome, ORCA_PORT: "0", ORCA_HC_BIN: core.writeRelayIn(root, "hc-1106-relay"), HC_SESSION: "orca-1106-e2e",
        XDG_RUNTIME_DIR: join(root, "xdg-rt"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config"),
      };
      const boot: Boot = async (machineName, extraEnv = {}) => {
        for (const server of running.splice(0)) await server.stop();
        const toml = machineName === null ? "" : `[board]\nmachine_name = ${JSON.stringify(machineName)}\n`;
        writeFileSync(join(orcaHome, "config", "config.toml"), toml, "utf8");
        const server = await bootWithBoardClock((now) => startServer({
          boardDistDir: tools.distDir, configOptions: { env: { ...env, ...extraEnv }, homeDir: join(root, "home") }, sessionLocator: EMPTY_SESSIONS, now,
        }));
        running.push(server);
        return server;
      };
      await body({ tools, boot });
    } finally {
      for (const server of running) await server.stop();
      if (core !== null) await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

const MemberSchema = z.object({ id: z.string(), machineLabel: z.string().nullable() });
const AgentsSchema = z.object({ projects: z.array(z.object({ agents: z.array(MemberSchema).optional(), terminals: z.array(MemberSchema).optional() })) });
const QuestionsSchema = z.object({ questions: z.array(z.object({ kind: z.string(), agentId: z.string().nullable(), machineLabel: z.string().nullable() })) });

async function ownerGet(server: RunningServer, path: string): Promise<string> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}${path}`, { headers: ownerHeaders(server) });
  const text = await res.text();
  return res.status === 200 ? text : `{"error":${JSON.stringify(`${path} HTTP ${String(res.status)}`)}}`;
}

/** machineLabel of every AI / plain terminal (by id) and of every login question (`login:<agentId>`), as the owner reads them. */
async function readApiLabels(server: RunningServer): Promise<Readonly<Record<string, string | null>>> {
  const out: Record<string, string | null> = {};
  const agents = AgentsSchema.safeParse(parseJson(await ownerGet(server, "/agents"), z.unknown()));
  for (const group of agents.success ? agents.data.projects : []) {
    for (const m of [...(group.agents ?? []), ...(group.terminals ?? [])]) out[m.id] = m.machineLabel;
  }
  const questions = QuestionsSchema.safeParse(parseJson(await ownerGet(server, "/questions"), z.unknown()));
  for (const q of questions.success ? questions.data.questions : []) if (q.kind === "login") out[`login:${q.agentId ?? "machine"}`] = q.machineLabel;
  return out;
}

function wantedLabels(localLabel: string): Readonly<Record<string, string>> {
  const local = [IDS.lead, IDS.login, IDS.shell, `login:${IDS.login}`].map((id) => [id, localLabel] as const);
  const remote = [IDS.remoteAi, IDS.remoteLogin, IDS.remoteShell, `login:${IDS.remoteLogin}`].map((id) => [id, REMOTE] as const);
  return Object.fromEntries([...local, ...remote]);
}

it.each([
  ["没配：系统电脑名去掉末尾 .local", null, {}, HOST_LABEL],
  ["config.toml 写了 machine_name（前后空白去掉）", "  desk-override  ", {}, "desk-override"],
  ["ORCA_MACHINE_NAME 比 config.toml 优先", "desk-override", { ORCA_MACHINE_NAME: "lab-tower" }, "lab-tower"],
] as const)("[AC-1] %s：本机 AI、普通终端、等登录问题都带这个显示名；remote-box 上的照旧带登记名", async (caseName, machineName, extraEnv, label) => {
  await withStage(async ({ boot }) => {
    const server = await boot(machineName, extraEnv);
    await expect.poll(async () => readApiLabels(server), { ...POLL, message: `${caseName}：GET /api/agents、/api/questions 的 machineLabel（本机应为 ${label}）` })
      .toEqual(wantedLabels(label));
  });
});

type Press = (target: Locator) => Promise<void>;
const CLICK: Press = (target) => target.click();
const TAP: Press = (target) => target.tap();
const LIST_SELECTOR = '[data-testid="sidebar-project-list"], [data-testid="project-list"]';
// 只认项目行和树上的行：底栏的「更多」也带 aria-expanded，点了会盖住列表。
const COLLAPSED = '[data-testid^="project-row-"] [aria-expanded="false"], [role="treeitem"][aria-expanded="false"]';

async function expandAll(scope: Locator, press: Press): Promise<void> {
  const collapsed = scope.locator(COLLAPSED).filter({ visible: true });
  for (let round = 0; round < 24 && (await collapsed.count()) > 0; round += 1) await press(collapsed.first());
}

/** Opens the AI's conversation from the visible list, or (phone, inside a conversation) from the drawer. */
async function openAi(page: Page, agentId: string, press: Press): Promise<void> {
  let scope = page.locator(LIST_SELECTOR).filter({ visible: true }).first();
  const viaDrawer = (await scope.count()) === 0;
  if (viaDrawer) {
    await press(page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first());
    scope = page.locator('[role="dialog"]').filter({ visible: true }).first();
    await scope.waitFor({ state: "visible", timeout: 5_000 });
  }
  const open = scope.getByTestId(`agent-open-${agentId}`);
  await expect.poll(async () => { await expandAll(scope, press); return open.count(); }, { ...POLL, message: `列表里有 ${agentId}` }).toBeGreaterThan(0);
  await press(open.first());
  if (viaDrawer) await scope.waitFor({ state: "hidden", timeout: 4_000 });
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 5_000 });
}

async function metaText(page: Page): Promise<string> {
  return page.getByTestId("conversation-header-meta").filter({ visible: true }).first().innerText();
}

async function bannerText(page: Page): Promise<string> {
  const banner = page.getByTestId("composer-lock-banner").filter({ visible: true });
  return (await banner.count()) > 0 ? banner.first().innerText() : "(没有锁住条)";
}

async function pageMachineCode(page: Page): Promise<string | null> {
  return (await page.locator("body").innerText()).match(MACHINE_CODE_RE)?.[0] ?? null;
}

/** Problems of the list/sidebar rows: m1 rows carry no `.machine-tag` and no local name; remote-box rows carry exactly one tag `remote-box`. */
async function rowProblems(page: Page, press: Press, localName: string): Promise<readonly string[]> {
  const list = page.locator(LIST_SELECTOR).filter({ visible: true }).first();
  const problems: string[] = [];
  for (const [id, local] of [[IDS.lead, true], [IDS.shell, true], [IDS.remoteAi, false], [IDS.remoteShell, false]] as const) {
    const rows = list.locator(`[role="treeitem"][data-terminal-id="${id}"]`).filter({ visible: true });
    await expect.poll(async () => { await expandAll(list, press); return rows.count(); }, { ...POLL, message: `列表里看得到 ${id}` }).toBeGreaterThan(0);
    const [text, tags] = [await rows.first().innerText(), (await rows.first().locator(".machine-tag").allInnerTexts()).map((s) => s.trim())];
    const where = `${id}：${JSON.stringify({ text, tags })}`;
    if (local && tags.length > 0) problems.push(`看板所在设备的行挂了设备标签 ${where}`);
    if (local && (text.includes(localName.slice(0, 11)) || text.includes("本机"))) problems.push(`看板所在设备的行写了设备名或「本机」 ${where}`);
    if (!local && JSON.stringify(tags) !== JSON.stringify([REMOTE])) problems.push(`别的设备的行没照旧挂 ${REMOTE} 标签 ${where}`);
  }
  return problems;
}

const LayoutSchema = z.object({
  pageScrollWidth: z.number(), viewportWidth: z.number(), headerScrollWidth: z.number(), headerClientWidth: z.number(),
  metaHeight: z.number(), metaLineHeight: z.number(), metaRight: z.number(), statusRight: z.number(), statusWidth: z.number(),
  dotWidth: z.number(), nameClipped: z.boolean(), nameFits: z.boolean(), inputFontPx: z.number(),
});

/** Problems of the visible header: overflow, wrapped meta line, lost status, device name not clipped/fitting, composer font < 16px. */
async function layoutProblems(page: Page, namePrefix: string, nameMode: "clipped" | "fits" | "any"): Promise<readonly string[]> {
  const raw: unknown = await page.evaluate(`(() => {
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const meta = [...document.querySelectorAll('[data-testid="conversation-header-meta"]')].find(visible);
    const header = meta.closest("header");
    const ms = getComputedStyle(meta);
    const lh = Number.parseFloat(ms.lineHeight);
    const status = meta.querySelector('[role="group"]');
    const sr = status ? status.getBoundingClientRect() : { right: 0, width: 0 };
    const dot = status ? status.querySelector("svg") : null;
    const leaves = [...meta.querySelectorAll("*")].filter((el) => (el.textContent || "").includes(${JSON.stringify(namePrefix)}));
    const leaf = leaves[leaves.length - 1] || null;
    const input = [...document.querySelectorAll("textarea, input[type=text], [contenteditable=true]")].find(visible);
    return {
      pageScrollWidth: document.documentElement.scrollWidth, viewportWidth: window.innerWidth,
      headerScrollWidth: header.scrollWidth, headerClientWidth: header.clientWidth,
      metaHeight: meta.getBoundingClientRect().height, metaLineHeight: Number.isFinite(lh) ? lh : Number.parseFloat(ms.fontSize) * 1.3,
      metaRight: meta.getBoundingClientRect().right, statusRight: sr.right, statusWidth: sr.width, dotWidth: dot ? dot.getBoundingClientRect().width : 0,
      nameClipped: leaf !== null && ((leaf.scrollWidth > leaf.clientWidth + 1 && getComputedStyle(leaf).textOverflow === "ellipsis") || (leaf.textContent || "").includes("\\u2026")),
      nameFits: leaf !== null && leaf.scrollWidth <= leaf.clientWidth + 1,
      inputFontPx: input ? Number.parseFloat(getComputedStyle(input).fontSize) : 0,
    };
  })()`);
  const l = LayoutSchema.parse(raw);
  const checks: readonly (readonly [boolean, string])[] = [
    [l.pageScrollWidth <= l.viewportWidth + 1, "整页横向溢出"],
    [l.headerScrollWidth <= l.headerClientWidth + 1, "页头横向溢出"],
    [l.metaHeight <= l.metaLineHeight * 1.5 + 1, "副标题折行"],
    [l.statusWidth > 0 && l.dotWidth > 0, "状态字或圆点不见了"],
    [l.statusRight <= Math.min(l.viewportWidth, l.metaRight) + 1, "状态被挤出视口"],
    [l.inputFontPx >= 16, "输入框字号小于 16px"],
    [nameMode !== "clipped" || l.nameClipped, "长设备名没有省略显示"],
    [nameMode !== "fits" || l.nameFits, "短设备名没有完整显示"],
  ];
  return checks.filter(([ok]) => !ok).map(([, msg]) => `${msg}：${JSON.stringify(l)}`);
}

it("[AC-2][AC-3][AC-4][AC-5] 电脑 1280×800：配置了 studio-desk，本机 AI 页头不写 studio-desk、等登录锁住条写 studio-desk，remote-box 上的 AI 页头写 remote-box；左栏只标 remote-box；整页没有内部代号", async () => {
  await withStage(async ({ tools, boot }) => {
    const page = await tools.openBoard(await boot(CONFIGURED), "zh-CN", { viewport: DESKTOP });
    expect(await pageMachineCode(page), "总览整页没有内部代号").toBeNull();
    await openAi(page, IDS.lead, CLICK);
    await expect.poll(async () => metaText(page), { ...POLL, message: "本机 AI 页头不写本机显示名（#1611 / 决定第 165 条）" }).not.toContain(CONFIGURED);
    expect(await layoutProblems(page, CONFIGURED, "any"), "电脑本机 AI 页头").toEqual([]);
    expect(await rowProblems(page, CLICK, CONFIGURED), "电脑左栏").toEqual([]);
    expect(await pageMachineCode(page), "本机 AI 对话 + 左栏全部展开").toBeNull();

    await openAi(page, IDS.remoteAi, CLICK);
    await expect.poll(async () => metaText(page), { ...POLL, message: "别的设备上的 AI 页头显示登记名" }).toContain(REMOTE);
    expect(await layoutProblems(page, REMOTE, "fits"), "电脑 remote-box 上的 AI 页头").toEqual([]);
    expect(await pageMachineCode(page), "remote-box 上的 AI 对话").toBeNull();

    await openAi(page, IDS.login, CLICK);
    await expect.poll(async () => metaText(page), { ...POLL, message: "等登录的本机 AI 页头不写本机显示名" }).not.toContain(CONFIGURED);
    await expect.poll(async () => bannerText(page), { ...POLL, message: "等登录锁住条写本机显示名" }).toContain(CONFIGURED);
    expect(`${await bannerText(page)}\n${await metaText(page)}`, "锁住条和页头不说「本机」").not.toContain("本机");
    expect(await pageMachineCode(page), "等登录的本机 AI 对话").toBeNull();
  });
});

it("[AC-2][AC-3][AC-5] 手机 390×844 用手指：首页列表只标 remote-box；tap 打开本机 AI，页头不写本机长显示名、不折行不溢出、状态还在、输入框 ≥16px；从抽屉 tap 打开 remote-box 上的 AI 页头写 remote-box", async () => {
  await withStage(async ({ tools, boot }) => {
    const page = await tools.openBoard(await boot(LONG_NAME), "en", { viewport: PHONE, hasTouch: true });
    expect(await rowProblems(page, TAP, LONG_NAME), "手机首页列表").toEqual([]);
    expect(await pageMachineCode(page), "手机首页").toBeNull();
    await openAi(page, IDS.lead, TAP);
    await expect.poll(async () => metaText(page), { ...POLL, message: "手机本机 AI 页头不写本机长显示名（#1611 / 决定第 165 条）" }).not.toContain(LONG_NAME.slice(0, 16));
    expect(await layoutProblems(page, LONG_NAME.slice(0, 12), "any"), "手机本机 AI 页头").toEqual([]);
    expect(await pageMachineCode(page), "手机本机 AI 对话").toBeNull();

    await openAi(page, IDS.remoteAi, TAP);
    await expect.poll(async () => metaText(page), { ...POLL, message: "手机上别的设备 AI 页头显示登记名" }).toContain(REMOTE);
    expect(await layoutProblems(page, REMOTE, "any"), "手机 remote-box 上的 AI 页头").toEqual([]);
    expect(await pageMachineCode(page), "手机 remote-box 上的 AI 对话").toBeNull();
  });
});

it("[AC-1][AC-2][AC-4] 没配显示名时等登录锁住条显示系统电脑名（去掉 .local）、本机 AI 页头不写；config.toml 改成 studio-desk 重启后，等登录锁住条跟着变", async () => {
  await withStage(async ({ tools, boot }) => {
    const before = await tools.openBoard(await boot(null), "zh-CN", { viewport: DESKTOP });
    await openAi(before, IDS.lead, CLICK);
    expect(await metaText(before), "没配时本机 AI 页头不写系统电脑名（#1611 / 决定第 165 条）").not.toContain(HOST_LABEL);
    expect(await metaText(before), "去掉了末尾 .local").not.toContain(".local");
    await openAi(before, IDS.login, CLICK);
    await expect.poll(async () => bannerText(before), { ...POLL, message: "没配时等登录锁住条显示系统电脑名" }).toContain(HOST_LABEL);
    expect(await bannerText(before), "锁住条去掉了末尾 .local").not.toContain(".local");

    const after = await tools.openBoard(await boot(CONFIGURED), "zh-CN", { viewport: DESKTOP });
    await openAi(after, IDS.lead, CLICK);
    expect(await metaText(after), "改了配置后本机 AI 页头仍不写本机显示名").not.toContain(CONFIGURED);
    expect(await metaText(after), "不再显示系统电脑名").not.toContain(HOST_LABEL);
    await openAi(after, IDS.login, CLICK);
    await expect.poll(async () => bannerText(after), { ...POLL, message: "改了配置后等登录锁住条跟着变" }).toContain(CONFIGURED);
  });
});
