import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { chromium, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { expect, it } from "vitest";
import { z } from "zod";
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #532 验收标准第 6 条（真浏览器 + 假 herdr-core，手机宽 390×844）：能切到工单页、能用项目筛选控件，整页不出现横向滚动。
// 造的看板：两个带 GitHub origin 的仓库（remote_repo）、一个没 origin 的本地仓库（local）、一个不在仓库里的目录（其他），
// 各有一个 AI。标签怎么找：页面上看得见的 role="tab"、名字是「工单」；首页上看不到时，先从整页列表点开一个 AI 再找
// （两种进法都算能切到）。工单页是 `data-testid="sidebar-issues-page"`。筛选控件可以是原生 <select>，也可以是
// role=combobox / listbox / radiogroup，点项目名选中。
const BOARD_ROOT = resolve(import.meta.dirname, "../../board");
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const NARROW = { width: 390, height: 844 } as const;
const FIRST_CREATED_MS = Date.parse("2026-12-09T09:00:00.000Z");

interface DirSpec {
  readonly dir: string;
  readonly origin: string | null;
  readonly git: boolean;
  readonly ai: string;
  readonly address: string;
}

const DIRS: readonly DirSpec[] = [
  { dir: "alpha-remote", origin: "https://github.com/example-org/alpha-remote.git", git: true, ai: "alpha-ai", address: "t1" },
  { dir: "beta-remote", origin: "https://github.com/example-org/beta-remote.git", git: true, ai: "beta-ai", address: "t2" },
  { dir: "gamma-local", origin: null, git: true, ai: "gamma-ai", address: "t3" },
  { dir: "loose-dir", origin: null, git: false, ai: "loose-ai", address: "t4" },
];

function coreRecord(rootDir: string, spec: DirSpec, index: number): Record<string, unknown> {
  const cwd = join(rootDir, spec.dir);
  const createdMs = FIRST_CREATED_MS + index * 1_000;
  return {
    address: spec.address, name: spec.ai, labels: {}, parent: null, cwd, state: "live", title: "",
    created_ms: createdMs, pid: 5_200 + index, argv: ["claude"],
    foreground: { pid: 6_200 + index, name: "claude", argv: ["claude"], cwd },
    turn: 1, reported: true, status: { state: "idle", app: "claude-code" }, status_ms: createdMs + 60_000,
  };
}

async function writeFakeCore(rootDir: string): Promise<string> {
  const terminals = DIRS.map((spec, index) => coreRecord(rootDir, spec, index));
  const script = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    `const terminals = ${JSON.stringify(terminals)};`,
    "const send = (obj) => process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, obj)) + '\\n');",
    "if (process.argv[2] !== 'connect') { process.stderr.write('fake hc (#532): only connect\\n'); process.exit(2); }",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'hello') return send({ id, result: { core: { id: 'local-core', name: 'local-host' } } });",
    "  if (method === 'events.subscribe') return send({ id, result: { seq: 1, terminals } });",
    "  if (method === 'terminal.list') return send({ id, result: { terminals, hidden_finished: 0, machines: [] } });",
    "  if (method === 'machine.list') return send({ id, result: { machines: [] } });",
    "  if (method === 'terminal.read') return send({ id, result: { text: 'ISSUES_TAB_532', complete: true, how: 'screen', why: null } });",
    "});",
  ].join("\n");
  const binPath = join(rootDir, "fake-hc-issues-tab");
  await writeFile(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  return binPath;
}

async function startIssuesTabServer(rootDir: string): Promise<RunningServer> {
  for (const spec of DIRS) {
    const dir = join(rootDir, spec.dir);
    await mkdir(dir, { recursive: true });
    if (spec.git) execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    if (spec.origin !== null) execFileSync("git", ["-C", dir, "remote", "add", "origin", spec.origin], { stdio: "ignore" });
  }
  const fakeCore = await writeFakeCore(rootDir);
  const boardDist = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_ROOT, logLevel: "silent", plugins: [react()], build: { emptyOutDir: true, outDir: boardDist } });
  const env = {
    ORCA_HC_BIN: fakeCore, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0",
    HC_SESSION: "isolated-board-issues-tab-e2e-532",
    XDG_DATA_HOME: join(rootDir, "xdg-data"), XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
  };
  return bootWithBoardClock((now) => startServer({ sessionLocator: NO_SESSION, boardDistDir: boardDist, configOptions: { env }, now }));
}

async function asOwner(server: RunningServer, method: "GET" | "POST", path: string): Promise<string> {
  const response = await fetch(new URL(path, server.baseUrl), {
    method, headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  if (response.status !== 200) throw new Error(`${method} ${path} answered ${String(response.status)}`);
  return response.text();
}

const ProjectsSchema = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })) });

async function visibleIssuesTab(page: Page): Promise<Locator | null> {
  const tabs = page.getByRole("tab", { name: "工单", exact: true });
  const count = await tabs.count();
  for (let i = 0; i < count; i += 1) {
    const tab = tabs.nth(i);
    if (await tab.isVisible()) return tab;
  }
  return null;
}

async function findIssuesTab(page: Page, openAi: string): Promise<Locator> {
  await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
  await page.waitForTimeout(300);
  const onLanding = await visibleIssuesTab(page);
  if (onLanding !== null) return onLanding;
  await page.getByTestId("project-list").getByText(openAi, { exact: true }).first().click({ timeout: 8_000 });
  await expect.poll(async () => (await visibleIssuesTab(page)) !== null, {
    message: "390px 宽：首页和点开一个 AI 之后，页面上都找不到看得见的「工单」标签", timeout: 5_000,
  }).toBe(true);
  const found = await visibleIssuesTab(page);
  if (found === null) throw new Error("「工单」标签又不见了");
  return found;
}

async function chooseProject(issuesPage: Locator, name: string): Promise<void> {
  const select = issuesPage.locator("select");
  if ((await select.count()) > 0) {
    await select.first().selectOption({ label: name });
    return;
  }
  const inline = issuesPage.locator('[role="listbox"] [role="option"], [role="radiogroup"] [role="radio"]').filter({ hasText: name });
  if ((await inline.count()) > 0) {
    await inline.first().click();
    return;
  }
  await issuesPage.locator('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"]').first().click();
  await issuesPage.page().locator('[role="option"], [role="menuitemradio"]').filter({ hasText: name }).first().click();
}

async function selectedProject(issuesPage: Locator): Promise<string | null> {
  const select = issuesPage.locator("select");
  if ((await select.count()) > 0) {
    const text = await select.first().locator("option:checked").textContent();
    return z.string().parse((text ?? "").trim());
  }
  const chosen = issuesPage.locator('[role="option"][aria-selected="true"], [role="radio"][aria-checked="true"]');
  if ((await chosen.count()) > 0) return ((await chosen.first().textContent()) ?? "").trim();
  return ((await issuesPage.locator('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"]').first().textContent()) ?? "").trim();
}

const OverflowSchema = z.object({ pageOverflow: z.number(), pageRight: z.number(), pageLeft: z.number() });

it("#532 第 6 条：手机宽度 390px 下能切到工单页、能用项目筛选控件选中一个 remote_repo 项目，整页不出现横向滚动", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "orca-board-issues-tab-532-"));
  const cleanups: (() => Promise<void>)[] = [() => rm(rootDir, { recursive: true, force: true })];
  try {
    const server = await startIssuesTabServer(rootDir);
    cleanups.unshift(() => server.stop());
    const projects = parseJson(await asOwner(server, "GET", "/api/agents"), ProjectsSchema).projects;
    const remote = projects.filter((p) => p.kind === "remote_repo").map((p) => p.name);
    expect(remote.length, `假看板里应有两个 remote_repo 项目，实际：${JSON.stringify(projects)}`).toBe(2);
    const target = remote[1] ?? "";

    const code = await mintBoardPairingCode(server);
    const browser = await chromium.launch({
      args: [...CHROMIUM_LAUNCH_ARGS], headless: true,
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    });
    cleanups.unshift(() => browser.close());
    const page = await browser.newPage({ locale: "zh-CN", viewport: NARROW });
    await page.goto(new URL(`/#code=${encodeURIComponent(code)}`, server.baseUrl).href);

    const tab = await findIssuesTab(page, "alpha-ai");
    await tab.click();
    await expect.poll(() => tab.getAttribute("aria-selected"), { message: "点了「工单」它就是选中的", timeout: 5_000 }).toBe("true");
    const issuesPage = page.getByTestId("sidebar-issues-page");
    await issuesPage.waitFor({ state: "visible", timeout: 5_000 });

    await chooseProject(issuesPage, target);
    await expect.poll(() => selectedProject(issuesPage), { message: `390px 宽下用筛选控件选中「${target}」`, timeout: 5_000 }).toBe(target);
    await expect(issuesPage.isVisible(), "选完工单页还在").resolves.toBe(true);

    const measured = OverflowSchema.parse(await page.evaluate(`(() => {
      const el = document.querySelector('[data-testid="sidebar-issues-page"]');
      const box = el.getBoundingClientRect();
      return {
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        pageRight: box.right, pageLeft: box.left,
      };
    })()`));
    expect(measured.pageOverflow, "390px 宽整页没有横向滚动").toBeLessThanOrEqual(0);
    expect(measured.pageLeft, "工单页左边不出屏").toBeGreaterThanOrEqual(-0.5);
    expect(measured.pageRight, "工单页右边不出屏").toBeLessThanOrEqual(NARROW.width + 0.5);
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
});
