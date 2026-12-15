import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { chromium, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { expect, it } from "vitest";
import { z } from "zod";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  CHROMIUM_LAUNCH_ARGS,
  bootWithBoardClock,
  mintBoardPairingCode,
  resolveBoardBrowserExecutable,
} from "./board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "./index.ts";

// #546 验收标准第 13 条（真浏览器 + 假 herdr-core，手机宽 360×800）：左栏 CI 页整页没有横向滚动，运行行能点（点了在新标签页
// 打开那次运行）。看板：两个带 GitHub origin 的仓库（remote_repo），各有一个 AI。`ci.list`（GET /api/ci）在浏览器里拦下来，
// 回造好的数据（假仓库名、假机器名）；github.com 的页也拦下来回一页空白，不出网。
// 标签怎么找：看得见的 role="tab"、名字「CI」；首页上看不到时先从整页列表点开一个 AI 再找。运行行是 href 等于 html_url 的链接。
const BOARD_ROOT = resolve(import.meta.dirname, "../../board");
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const NARROW = { width: 360, height: 800 } as const;
const FIRST_CREATED_MS = Date.parse("2026-12-09T09:00:00.000Z");

interface DirSpec {
  readonly dir: string;
  readonly origin: string;
  readonly ai: string;
  readonly address: string;
}

const DIRS: readonly DirSpec[] = [
  { dir: "alpha-remote", origin: "https://github.com/example-org/alpha-remote.git", ai: "alpha-ai", address: "t1" },
  { dir: "beta-remote", origin: "https://github.com/example-org/beta-remote.git", ai: "beta-ai", address: "t2" },
];

function coreRecord(rootDir: string, spec: DirSpec, index: number): Record<string, unknown> {
  const cwd = join(rootDir, spec.dir);
  const createdMs = FIRST_CREATED_MS + index * 1_000;
  return {
    address: spec.address, name: spec.ai, labels: {}, parent: null, cwd, state: "live", title: "",
    created_ms: createdMs, pid: 5_300 + index, argv: ["claude"],
    foreground: { pid: 6_300 + index, name: "claude", argv: ["claude"], cwd },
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
    "if (process.argv[2] !== 'connect') { process.stderr.write('fake hc (#546): only connect\\n'); process.exit(2); }",
    "createInterface({ input: process.stdin }).on('line', (line) => {",
    "  if (!line.trim()) return;",
    "  const { id, method } = JSON.parse(line);",
    "  if (method === 'hello') return send({ id, result: { core: { id: 'local-core', name: 'local-host' } } });",
    "  if (method === 'events.subscribe') return send({ id, result: { seq: 1, terminals } });",
    "  if (method === 'terminal.list') return send({ id, result: { terminals, hidden_finished: 0, machines: [] } });",
    "  if (method === 'machine.list') return send({ id, result: { machines: [] } });",
    "  if (method === 'terminal.read') return send({ id, result: { text: 'CI_TAB_546', complete: true, how: 'screen', why: null } });",
    "});",
  ].join("\n");
  const binPath = join(rootDir, "fake-hc-ci-tab");
  await writeFile(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  return binPath;
}

async function startCiTabServer(rootDir: string): Promise<RunningServer> {
  for (const spec of DIRS) {
    const dir = join(rootDir, spec.dir);
    await mkdir(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    execFileSync("git", ["-C", dir, "remote", "add", "origin", spec.origin], { stdio: "ignore" });
  }
  const fakeCore = await writeFakeCore(rootDir);
  const boardDist = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_ROOT, logLevel: "silent", plugins: [react()], build: { emptyOutDir: true, outDir: boardDist } });
  const env = {
    ORCA_HC_BIN: fakeCore, ORCA_HOME: join(rootDir, "orca-home"), ORCA_PORT: "0",
    HC_SESSION: "isolated-board-ci-tab-e2e-546",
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

const STARTED_AT = "2026-12-09T09:30:00.000Z";
const LONG_WORKFLOW = "wf-a-rather-long-workflow-name-that-should-wrap-or-truncate-on-phones";
const LONG_BRANCH = "feature/an-unusually-long-branch-name-for-narrow-layout-checks";

function runUrl(repo: string, id: number): string {
  return `https://github.com/example-org/${repo}/actions/runs/${String(id)}`;
}

function ciProject(projectId: string, repo: string, base: number): Record<string, unknown> {
  const active = (id: number, runnerKind: string, runnerName: string | null) => ({
    id, workflowName: LONG_WORKFLOW, branch: LONG_BRANCH, event: "push", startedAt: STARTED_AT, htmlUrl: runUrl(repo, id),
    jobs: [{ id: id * 10, name: `job-${String(id)}`, status: "in_progress", runnerKind, runnerName, htmlUrl: `${runUrl(repo, id)}/job/${String(id * 10)}` }],
    jobsError: null,
  });
  const done = (id: number, conclusion: string) => ({
    id, workflowName: LONG_WORKFLOW, branch: LONG_BRANCH, event: "push", startedAt: STARTED_AT, htmlUrl: runUrl(repo, id), conclusion,
  });
  return {
    projectId, projectName: repo, owner: "example-org", repo,
    queued: [active(base + 1, "unassigned", null)],
    inProgress: [active(base + 2, "self_hosted", "fake-self-hosted-runner-with-a-long-name")],
    completed: [done(base + 3, "success"), done(base + 4, "failure"), done(base + 5, "cancelled")],
    runners: { status: "available", items: [{ name: "fake-self-hosted-runner-with-a-long-name", online: true, busy: true, labels: ["self-hosted"] }] },
    error: null,
  };
}

async function visibleCiTab(page: Page): Promise<Locator | null> {
  const tabs = page.getByRole("tab", { name: "CI", exact: true });
  const count = await tabs.count();
  for (let i = 0; i < count; i += 1) {
    const tab = tabs.nth(i);
    if (await tab.isVisible()) return tab;
  }
  return null;
}

async function findCiTab(page: Page, openAi: string): Promise<Locator> {
  await page.getByTestId("project-list").waitFor({ state: "visible", timeout: 8_000 });
  await page.waitForTimeout(300);
  const onLanding = await visibleCiTab(page);
  if (onLanding !== null) return onLanding;
  await page.getByTestId("project-list").getByText(openAi, { exact: true }).first().click({ timeout: 8_000 });
  await expect.poll(async () => (await visibleCiTab(page)) !== null, {
    message: "360px 宽：首页和点开一个 AI 之后，页面上都找不到看得见的「CI」标签", timeout: 5_000,
  }).toBe(true);
  const found = await visibleCiTab(page);
  if (found === null) throw new Error("「CI」标签又不见了");
  return found;
}

const MeasuredSchema = z.object({
  pageOverflow: z.number(),
  link: z.object({ left: z.number(), right: z.number(), height: z.number(), hitIsLink: z.boolean() }),
});

it("#546 第 13 条：手机宽度 360px 下 CI 页整页没有横向滚动，运行行能点（点了在新标签页打开那次运行）", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "orca-board-ci-tab-546-"));
  const cleanups: (() => Promise<void>)[] = [() => rm(rootDir, { recursive: true, force: true })];
  try {
    const server = await startCiTabServer(rootDir);
    cleanups.unshift(() => server.stop());
    const projects = parseJson(await asOwner(server, "GET", "/api/agents"), ProjectsSchema).projects;
    const remote = projects.filter((p) => p.kind === "remote_repo");
    expect(remote.length, `假看板里应有两个 remote_repo 项目，实际：${JSON.stringify(projects)}`).toBe(2);
    const ciProjects = remote.map((p, i) => ciProject(p.id, p.name, (i + 1) * 1_000));
    const target = runUrl(remote[0]?.name ?? "", 1_002);

    const code = await mintBoardPairingCode(server);
    const browser = await chromium.launch({
      args: [...CHROMIUM_LAUNCH_ARGS], headless: true,
      executablePath: resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() }),
    });
    cleanups.unshift(() => browser.close());
    const context = await browser.newContext({ locale: "zh-CN", viewport: NARROW });
    await context.route((url) => url.pathname === `${API_PREFIX}/ci`, async (route) => {
      const projectId = new URL(route.request().url()).searchParams.get("projectId");
      const body = { projects: projectId === null ? ciProjects : ciProjects.filter((p) => p["projectId"] === projectId) };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await context.route("https://github.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>run</title>" }));
    const page = await context.newPage();
    await page.goto(new URL(`/#code=${encodeURIComponent(code)}`, server.baseUrl).href);

    const tab = await findCiTab(page, "alpha-ai");
    await tab.click();
    await expect.poll(() => tab.getAttribute("aria-selected"), { message: "点了「CI」它就是选中的", timeout: 5_000 }).toBe("true");
    const link = page.locator(`a[href="${target}"]`).first();
    await link.waitFor({ state: "visible", timeout: 5_000 });

    const measured = MeasuredSchema.parse(await page.evaluate(`(() => {
      const el = Array.from(document.querySelectorAll("a[href]")).find((a) => a.getAttribute("href") === ${JSON.stringify(target)});
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + Math.min(box.height / 2, 10));
      return {
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        link: { left: box.left, right: box.right, height: box.height, hitIsLink: hit !== null && el.contains(hit) },
      };
    })()`));
    expect(measured.pageOverflow, "360px 宽整页没有横向滚动").toBeLessThanOrEqual(0);
    expect(measured.link.left, "运行行左边不出屏").toBeGreaterThanOrEqual(-0.5);
    expect(measured.link.right, "运行行右边不出屏").toBeLessThanOrEqual(NARROW.width + 0.5);
    expect(measured.link.hitIsLink, "运行行没被别的东西盖住").toBe(true);

    const [popup] = await Promise.all([context.waitForEvent("page", { timeout: 5_000 }), link.click()]);
    await popup.waitForLoadState("domcontentloaded");
    expect(popup.url(), "点运行行在新标签页打开那次运行").toBe(target);
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
});
