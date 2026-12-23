import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Locator, Page } from "playwright-core";
import { startServer, type RunningServer } from "./index.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import {
  HerdrFinishedEventDataSchema,
  HerdrLabelsEventDataSchema,
} from "./adapters/herdr-types.ts";
import {
  bootWithBoardClock,
  bootWithDistCleanup,
  mintBoardPairingCode,
  resolvePrebuiltBoardDist,
  withBoardBrowserContext,
} from "./board-browser-test-fixture.ts";
import {
  startFakeHerdrServer,
  wireTerminalToSpec,
  type FakeHerdrServerHandle,
  type FakeHerdrTerminalSpec,
} from "./testing/fake-herdr-server.ts";

// #352 browser fixture: a fake herdr-core whose terminal records carry `parent` and `labels`, so the
// backend half (#351) and the board half (#352) are both exercised; the left column is read from the DOM.
//
// Selector contract the board follows (see the commit message of the #352 acceptance tests):
// - the left column is `aside.board-sidebar`; each project block in it carries `data-project-name`;
// - every terminal row (AI or plain) is `[role="treeitem"][data-terminal-id="<terminal id, e.g. m1:t3>"]`
//   with `aria-level` (tree roots of a project = 1, a child = its parent + 1), inside its project block;
//   a parent row comes before its children in document order (flat list or nested `role="group"` both work);
// - the `role=` / `group=` values are shown in elements carrying `data-label-key="role"` / `"group"`;
// - a collapsed place is opened by a `button` (or `role="button"`) with `aria-expanded="false"`.

const EMPTY_SESSION_LOCATOR: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
// 只认列表里的：底栏的「更多」也带 aria-expanded，点了会盖住列表。
const COLLAPSED_TOGGLE = ':is([data-testid="sidebar-project-list"], [data-testid="project-list"]) :is(button, [role="button"])[aria-expanded="false"]';
const MAX_EXPAND_CLICKS = 30;
const TREE_SCREEN = "TREE_352_SCREEN";

type TreeProject = "alpha-repo" | "beta-repo";

export interface TreeTerminal {
  readonly address: string;
  readonly name: string;
  readonly kind: "claude" | "agy" | "shell";
  readonly project: TreeProject;
  readonly parent: string | null;
  readonly labels?: Readonly<Record<string, string>>;
}

interface HcEvent {
  readonly type: string;
  readonly terminal: string;
  readonly data: unknown;
}

export interface TreeBoard {
  readonly page: Page;
  readonly sidebar: Locator;
  readonly hcRecord: (spec: TreeTerminal) => Record<string, unknown>;
  readonly pushEvents: (events: readonly HcEvent[]) => void;
}

function buildHcRecord(rootDir: string, spec: TreeTerminal, index: number): Record<string, unknown> {
  const cwd = join(rootDir, spec.project);
  const createdMs = Date.parse("2026-12-09T09:00:00.000Z") + index * 1_000;
  const base = {
    address: spec.address, name: spec.name, labels: spec.labels ?? {}, parent: spec.parent, cwd,
    state: "live", created_ms: createdMs, title: "", pid: 3_000 + index,
  };
  if (spec.kind === "shell") {
    return { ...base, argv: ["bash"], turn: 0, reported: false, status: null, status_ms: null,
      foreground: { pid: 4_000 + index, name: "bash", argv: ["bash"], cwd } };
  }
  const app = spec.kind === "claude" ? "claude-code" : "antigravity";
  return { ...base, argv: [spec.kind], turn: 1, reported: true, status: { state: "idle", app },
    status_ms: createdMs + 60_000, foreground: { pid: 4_000 + index, name: spec.kind, argv: [spec.kind], cwd } };
}

function toTreeTerminalSpec(rootDir: string, spec: TreeTerminal, index: number): FakeHerdrTerminalSpec {
  return wireTerminalToSpec(buildHcRecord(rootDir, spec, index), TREE_SCREEN);
}

// The fake core keeps its terminal list in step with the events it pushes, so a later terminal.list agrees.
function applyPushedEvent(fakeHerdr: FakeHerdrServerHandle, ev: HcEvent): void {
  if (ev.type === "created") {
    fakeHerdr.upsertTerminal(wireTerminalToSpec(ev.data, TREE_SCREEN), true);
    return;
  }
  if (ev.type === "removed") {
    fakeHerdr.removeTerminal(ev.terminal, true);
    return;
  }
  if (ev.type === "labels") {
    const parsed = HerdrLabelsEventDataSchema.parse(ev.data);
    fakeHerdr.setTerminalLabels(ev.terminal, parsed.labels, true);
    return;
  }
  if (ev.type === "finished") {
    const parsed = HerdrFinishedEventDataSchema.parse(ev.data);
    fakeHerdr.patchTerminal(ev.terminal, {
      state: "finished",
      exitCode: parsed.exit_code ?? null,
      finishedMs: parsed.finished_ms ?? null,
      reason: parsed.reason ?? null,
    });
    fakeHerdr.emitEvent({ type: "finished", terminal: ev.terminal, data: ev.data });
    return;
  }
  fakeHerdr.emitEvent({ type: ev.type, terminal: ev.terminal, data: ev.data });
}

async function startTreeFakeHerdr(rootDir: string, terminals: readonly TreeTerminal[]): Promise<FakeHerdrServerHandle> {
  for (const project of ["alpha-repo", "beta-repo"]) {
    const dir = join(rootDir, project);
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  }
  return startFakeHerdrServer({
    framed: true,
    terminals: terminals.map((spec, index) => toTreeTerminalSpec(rootDir, spec, index)),
  });
}

async function startTreeServer(rootDir: string, hcBin: string): Promise<RunningServer> {
  return bootWithDistCleanup(await resolvePrebuiltBoardDist(), (boardDistDir) => bootWithBoardClock((now) => startServer({
    boardDistDir, now,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: hcBin,
        HC_SESSION: "isolated-board-terminal-tree-e2e-352",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: EMPTY_SESSION_LOCATOR,
  })));
}

/** Opens the board, clicks `openByName` (an AI) so the left column appears, and hands over the page. */
export async function withTreeBoard(
  terminals: readonly TreeTerminal[],
  openByName: string,
  run: (board: TreeBoard) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-tree-352-"));
  let fakeHerdr: FakeHerdrServerHandle | null = null;
  let server: RunningServer | null = null;
  try {
    fakeHerdr = await startTreeFakeHerdr(rootDir, terminals);
    const activeHerdr = fakeHerdr;
    const running = await startTreeServer(rootDir, activeHerdr.hcBin);
    server = running;
    const code = await mintBoardPairingCode(running);
    await withBoardBrowserContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" }, async (context) => {
      const page = await context.newPage();
      await page.goto(`${running.baseUrl}/#code=${encodeURIComponent(code)}`);
      const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
      await list.waitFor({ state: "visible", timeout: 8_000 });
      const ownerProject = terminals.find((spec) => spec.name === openByName)?.project;
      const ownerScope = ownerProject !== undefined
        ? list.locator(`[data-testid^="project-section-"][data-project-name="${ownerProject}"]`)
        : list;
      const toggle = ownerScope.locator('[data-testid^="project-row-"] [aria-expanded="false"]').first();
      if ((await toggle.count()) > 0) await toggle.click();
      await ownerScope.getByText(openByName, { exact: true }).first().click();
      const sidebar = page.locator("aside.board-sidebar");
      await sidebar.waitFor({ state: "visible", timeout: 8_000 });
      await run({
        page,
        sidebar,
        hcRecord: (spec) => buildHcRecord(rootDir, spec, 50),
        pushEvents: (events) => {
          for (const ev of events) applyPushedEvent(activeHerdr, ev);
        },
      });
    });
  } finally {
    if (server !== null) await server.stop();
    await fakeHerdr?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/** Clicks every collapsed toggle in the left column until none is left (or the click budget runs out). */
export async function expandAllCollapsed(sidebar: Locator): Promise<void> {
  for (let i = 0; i < MAX_EXPAND_CLICKS; i += 1) {
    const toggle = sidebar.locator(COLLAPSED_TOGGLE).filter({ visible: true }).first();
    if ((await toggle.count()) === 0) return;
    await toggle.click();
  }
}

const SidebarRowSchema = z.object({
  id: z.string(),
  level: z.number().int().nullable(),
  project: z.string().nullable(),
  shown: z.boolean(),
  left: z.number().nullable(),
  top: z.number().nullable(),
  chips: z.array(z.object({ key: z.string(), text: z.string() })),
});
type SidebarRow = z.infer<typeof SidebarRowSchema>;

// Own content of a row = what is inside it but not inside a nested treeitem (its children).
const READ_SIDEBAR_ROWS = `(() => {
  const sidebar = document.querySelector("aside.board-sidebar");
  if (sidebar === null) return [];
  const ownedBy = (row, el) => el.closest('[role="treeitem"]') === row;
  const hasBox = (rect) => rect.width > 0 && rect.height > 0;
  const isVisibleEl = (el) => hasBox(el.getBoundingClientRect()) && getComputedStyle(el).visibility === "visible";
  const ownTextBoxes = (row) => {
    const boxes = [];
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const host = node.parentElement;
      if (host === null || !ownedBy(row, host) || node.data.trim() === "" || getComputedStyle(host).visibility !== "visible") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (hasBox(rect)) boxes.push(rect);
    }
    return boxes;
  };
  return Array.from(sidebar.querySelectorAll('[role="treeitem"][data-terminal-id]')).map((row) => {
    const boxes = ownTextBoxes(row);
    const level = Number.parseInt(row.getAttribute("aria-level") ?? "", 10);
    const project = row.closest("[data-project-name]");
    const chips = Array.from(row.querySelectorAll("[data-label-key]"))
      .filter((chip) => ownedBy(row, chip) && isVisibleEl(chip))
      .map((chip) => ({ key: chip.getAttribute("data-label-key") ?? "", text: (chip.textContent ?? "").trim() }));
    return {
      id: row.getAttribute("data-terminal-id") ?? "",
      level: Number.isInteger(level) ? level : null,
      project: project === null ? null : project.getAttribute("data-project-name"),
      shown: boxes.length > 0,
      left: boxes.length > 0 ? Math.min(...boxes.map((b) => b.left)) : null,
      top: boxes.length > 0 ? Math.min(...boxes.map((b) => b.top)) : null,
      chips,
    };
  });
})()`;

export interface SidebarTree {
  /** terminal id -> where it hangs: `root of project <name>` or `under <parent id>` (first row of that id). */
  readonly placement: Readonly<Record<string, string>>;
  /** terminal id -> how many rows carry it. */
  readonly counts: Readonly<Record<string, number>>;
  /** ids whose row is visible now (sorted). */
  readonly shown: readonly string[];
  /** children not indented further than, or not placed below, their parent. */
  readonly indentProblems: readonly string[];
  /** terminal id -> label key -> shown text (first row of that id). */
  readonly labels: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export const rootOf = (project: string): string => `root of project ${project}`;
export const under = (parentId: string): string => `under ${parentId}`;

interface Placement {
  readonly where: string;
  readonly parentId: string | null;
}

function placeRow(rows: readonly SidebarRow[], index: number): Placement {
  const row = rows[index];
  if (row === undefined || row.level === null || row.level < 1) return { where: "no aria-level", parentId: null };
  if (row.level === 1) {
    return { where: row.project === null ? "root outside any [data-project-name] block" : rootOf(row.project), parentId: null };
  }
  for (let j = index - 1; j >= 0; j -= 1) {
    const prev = rows[j];
    if (prev === undefined || prev.project !== row.project) break;
    if (prev.level !== null && prev.level < row.level) {
      return prev.level === row.level - 1 ? { where: under(prev.id), parentId: prev.id } : { where: "aria-level skips a level", parentId: null };
    }
  }
  return { where: "aria-level skips a level", parentId: null };
}

function indentProblem(child: SidebarRow, parent: SidebarRow): string | null {
  if (child.left === null || parent.left === null || child.top === null || parent.top === null) return `${child.id} or ${parent.id} has no visible text`;
  if (!(child.left > parent.left)) return `${child.id} is not indented past its parent ${parent.id} (${String(child.left)} <= ${String(parent.left)})`;
  if (!(child.top > parent.top)) return `${child.id} is not below its parent ${parent.id}`;
  return null;
}

export async function readSidebarTree(page: Page): Promise<SidebarTree> {
  const rows = z.array(SidebarRowSchema).parse(await page.evaluate(READ_SIDEBAR_ROWS));
  const placement: Record<string, string> = {};
  const counts: Record<string, number> = {};
  const labels: Record<string, Record<string, string>> = {};
  const firstRow = new Map<string, SidebarRow>();
  const parentOf = new Map<string, string>();
  rows.forEach((row, index) => {
    counts[row.id] = (counts[row.id] ?? 0) + 1;
    if (firstRow.has(row.id)) return;
    firstRow.set(row.id, row);
    const { where, parentId } = placeRow(rows, index);
    placement[row.id] = where;
    if (parentId !== null) parentOf.set(row.id, parentId);
    labels[row.id] = Object.fromEntries(row.chips.map((chip) => [chip.key, chip.text]));
  });
  const indentProblems: string[] = [];
  for (const [id, parentId] of parentOf) {
    const child = firstRow.get(id);
    const parent = firstRow.get(parentId);
    const problem = child !== undefined && parent !== undefined ? indentProblem(child, parent) : null;
    if (problem !== null) indentProblems.push(problem);
  }
  const shown = [...firstRow.values()].filter((row) => row.shown).map((row) => row.id).sort();
  return { placement, counts, shown, indentProblems, labels };
}
