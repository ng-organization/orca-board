import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { build as viteBuild } from "vite";
import { startServer, type RunningServer } from "./index.ts";
import type { SessionLocatorPort } from "./adapters/conversation-types.ts";
import { fakeHcHelloWireResult } from "./adapters/herdr-hello-test-fixture.ts";
import { CHROMIUM_LAUNCH_ARGS, bootWithBoardClock, mintBoardPairingCode, resolveBoardBrowserExecutable } from "./board-browser-test-fixture.ts";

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
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const BOARD_DIR = resolve(REPO_ROOT, "apps/board");
const EMPTY_SESSION_LOCATOR: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const COLLAPSED_TOGGLE = 'button[aria-expanded="false"], [role="button"][aria-expanded="false"]';
const MAX_EXPAND_CLICKS = 30;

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

const FAKE_HC_RUNTIME_LINES: readonly string[] = [
  "let seq = 1, framed = false, nextChannel = 1, eventChannel = null, inbox = Buffer.alloc(0);",
  "const writeFrame = (ch, kind, buf) => {",
  "  const h = Buffer.alloc(9);",
  "  h.writeUInt32LE(ch >>> 0, 0); h.writeUInt8(kind & 255, 4); h.writeUInt32LE(buf.length >>> 0, 5);",
  "  process.stdout.write(Buffer.concat([h, buf]));",
  "};",
  "const send = (obj) => {",
  "  const raw = JSON.stringify(obj);",
  "  if (framed) writeFrame(0, 0, Buffer.from(raw, 'utf8'));",
  "  else process.stdout.write(raw + '\\n');",
  "};",
  "const sendEvent = (params) => {",
  "  const line = JSON.stringify({ jsonrpc: '2.0', method: 'event', params }) + '\\n';",
  "  if (eventChannel !== null) writeFrame(eventChannel, 0, Buffer.from(line, 'utf8'));",
  "  else if (!framed) process.stdout.write(line);",
  "};",
  "const reply = (id, result) => { if (id !== undefined) send({ jsonrpc: '2.0', id, result }); };",
  "const handle = ({ id, method, params }) => {",
  "  if (method === 'hello') { const want = params?.framed === true; reply(id, { ...helloBase, framed: want }); if (want) framed = true; return; }",
  "  if (method === 'events.subscribe') { writeFileSync(pidFile, String(process.pid)); eventChannel = framed ? nextChannel++ : null; return reply(id, { seq, terminals, channel: eventChannel }); }",
  "  if (method === 'terminal.list') return reply(id, { terminals, hidden_finished: 0, machines: [] });",
  "  if (method === 'machine.list') return reply(id, { machines: [] });",
  "  if (method === 'terminal.read') return reply(id, { text: 'TREE_352_SCREEN', complete: true, how: 'screen', why: null });",
  "  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method', data: { kind: 'unknown_method' } } });",
  "};",
  "process.stdin.on('data', (chunk) => {",
  "  inbox = Buffer.concat([inbox, chunk]);",
  "  while (!framed) { const nl = inbox.indexOf(10); if (nl < 0) return; const line = inbox.subarray(0, nl).toString('utf8').trim(); inbox = inbox.subarray(nl + 1); if (line) handle(JSON.parse(line)); }",
  "  while (inbox.length >= 9) {",
  "    const len = inbox.readUInt32LE(5); if (inbox.length < 9 + len) return;",
  "    const ch = inbox.readUInt32LE(0), kind = inbox.readUInt8(4), body = inbox.subarray(9, 9 + len); inbox = inbox.subarray(9 + len);",
  "    if (ch === 0 && kind === 0) handle(JSON.parse(body.toString('utf8')));",
  "    else if (kind === 2) writeFrame(ch, 2, Buffer.alloc(0));",
  "  }",
  "});",
  "const applyEvent = (ev) => {",
  "  if (ev.type === 'created') terminals = [...terminals, ev.data];",
  "  if (ev.type === 'removed') terminals = terminals.filter((t) => t.address !== ev.terminal);",
  "  if (ev.type === 'labels') terminals = terminals.map((t) => (t.address === ev.terminal ? { ...t, labels: ev.data.labels } : t));",
  "  if (ev.type === 'finished') terminals = terminals.map((t) => (t.address === ev.terminal ? { ...t, ...ev.data, state: 'finished' } : t));",
  "};",
  "process.on('SIGUSR1', () => {",
  "  for (const ev of JSON.parse(readFileSync(eventsFile, 'utf8'))) {",
  "    applyEvent(ev); seq += 1; sendEvent({ seq, type: ev.type, terminal: ev.terminal, data: ev.data });",
  "  }",
  "});",
];

// The fake core keeps its terminal list in step with the events it pushes, so a later terminal.list agrees.
function writeFakeHc(rootDir: string, terminals: readonly Record<string, unknown>[]): string {
  const binPath = join(rootDir, "fake-hc-terminal-tree");
  const helloBase = fakeHcHelloWireResult();
  const script = [
    "#!/usr/bin/env node",
    'import { readFileSync, writeFileSync } from "node:fs";',
    `const pidFile = ${JSON.stringify(join(rootDir, "hc-events.pid"))};`,
    `const eventsFile = ${JSON.stringify(join(rootDir, "hc-events.json"))};`,
    `const helloBase = ${JSON.stringify(helloBase)};`,
    `let terminals = ${JSON.stringify(terminals)};`,
    ...FAKE_HC_RUNTIME_LINES,
  ].join("\n");
  writeFileSync(binPath, `${script}\n`, { encoding: "utf8", mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startTreeServer(rootDir: string, terminals: readonly TreeTerminal[]): Promise<RunningServer> {
  for (const project of ["alpha-repo", "beta-repo"]) {
    const dir = join(rootDir, project);
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  }
  const fakeHcBin = writeFakeHc(rootDir, terminals.map((spec, index) => buildHcRecord(rootDir, spec, index)));
  const distDir = join(rootDir, "board-dist");
  await viteBuild({ root: BOARD_DIR, logLevel: "silent", build: { outDir: distDir, emptyOutDir: true } });
  return bootWithBoardClock((now) => startServer({
    boardDistDir: distDir, now,
    configOptions: {
      env: {
        ORCA_HOME: join(rootDir, "orca-home"),
        ORCA_PORT: "0",
        ORCA_HC_BIN: fakeHcBin,
        HC_SESSION: "isolated-board-terminal-tree-e2e-352",
        XDG_RUNTIME_DIR: join(rootDir, "xdg-rt"),
        XDG_DATA_HOME: join(rootDir, "xdg-data"),
      },
    },
    sessionLocator: EMPTY_SESSION_LOCATOR,
  }));
}

/** Opens the board, clicks `openByName` (an AI) so the left column appears, and hands over the page. */
export async function withTreeBoard(
  terminals: readonly TreeTerminal[],
  openByName: string,
  run: (board: TreeBoard) => Promise<void>,
): Promise<void> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-board-tree-352-"));
  let server: RunningServer | null = null;
  let browser: Browser | null = null;
  try {
    server = await startTreeServer(rootDir, terminals);
    const code = await mintBoardPairingCode(server);
    const executablePath = resolveBoardBrowserExecutable({ bundledExecutablePath: chromium.executablePath() });
    browser = await chromium.launch({ executablePath, headless: true, args: [...CHROMIUM_LAUNCH_ARGS] });
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" })).newPage();
    await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(code)}`);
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
        writeFileSync(join(rootDir, "hc-events.json"), JSON.stringify(events), "utf8");
        process.kill(Number.parseInt(readFileSync(join(rootDir, "hc-events.pid"), "utf8").trim(), 10), "SIGUSR1");
      },
    });
  } finally {
    if (browser !== null) await browser.close();
    if (server !== null) await server.stop();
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
