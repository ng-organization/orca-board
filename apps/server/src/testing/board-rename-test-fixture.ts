import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { z } from "zod";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort } from "../index.ts";
import { FakeNameCore, type NameTerminalSpec } from "./board-rename-core-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";

// Browser harness for the conversation-name tests (#459): the real backend and board against FakeNameCore,
// read from outside the way a person (or a screen reader) meets them. Contract the board follows:
// - a left-column row is `aside.board-sidebar [role="treeitem"][data-terminal-id="<agent id>"]` (#352);
//   what the row shows is its own visible text (nested rows excluded);
// - a conversation is opened with its existing `agent-open-<agent id>` button;
// - the conversation head is the smallest element holding both `detail-back-button` and `stop-agent-button`
//   inside `conversation-view`;
// - the row has a rename control: a button whose accessible name matches the test's pattern; clicking it
//   puts the focus into an editable field (input, textarea or contenteditable); Enter saves;
// - a failed rename is announced in a visible `role="alert"` or `role="status"` element with text.

const ADR_DIR = resolve(import.meta.dirname, "../../../../docs/adr");
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const FAST_TOML = "[herdr]\nreconnect_initial_ms = 50\nreconnect_max_ms = 200\nmachine_poll_interval_ms = 200\n";
const WAIT = { timeout: 5_000, interval: 50 } as const;

/** A terminal address as text: `t2`, `t13p`, `m1:t2` (what must never be shown as a conversation's name). */
export const ADDRESS_PATTERN = /\b(?:m\d+:)?t\d+p?\b/u;

export interface RenameEnv {
  readonly root: string;
  readonly core: FakeNameCore;
  /** Starts a backend whose data folder (ORCA_HOME) is `<root>/<home>`; same `home` = same data as before. */
  readonly boot: (home?: string) => Promise<RunningServer>;
  readonly stop: (server: RunningServer) => Promise<void>;
  /** A new signed-in page (zh-CN) on `server`, showing the project list. */
  readonly open: (server: RunningServer) => Promise<Page>;
}

export interface RenameLayout {
  readonly terminals: readonly NameTerminalSpec[];
  /** Remote machines (all connected). */
  readonly machines?: readonly string[];
}

/** Makes `<root>/<name>` and returns it. */
export function folderIn(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Runs `body` against FakeNameCore holding what `layout` returns; everything lives in one temporary root. */
export async function withRenameBoard(layout: (root: string) => RenameLayout, body: (env: RenameEnv) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-rename-459-")));
    const servers = new Set<RunningServer>();
    const plan = layout(root);
    const core = await FakeNameCore.start(plan.terminals, plan.machines ?? []);
    try {
      const hcBin = core.relayIn(root);
      const boot = async (home = "orca-home"): Promise<RunningServer> => {
        const env = { ORCA_HOME: join(root, home), ORCA_PORT: "0", ORCA_HC_BIN: hcBin, HC_SESSION: "orca-rename-459-test" };
        const xdg = { XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config") };
        const server = await bootWithBoardClock((now) => startServer({
          boardDistDir: tools.distDir, sessionLocator: NO_SESSION, now,
          configOptions: { env: { ...env, ...xdg }, homeDir: folderIn(root, "home"), readFileText: () => FAST_TOML },
        }));
        servers.add(server);
        return server;
      };
      const stop = async (server: RunningServer): Promise<void> => { servers.delete(server); await server.stop(); };
      await body({ root, core, boot, stop, open: (server) => tools.openBoard(server, "zh-CN") });
    } finally {
      for (const server of servers) await server.stop();
      await core.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

const rowSelector = (agentId: string): string => `aside.board-sidebar [role="treeitem"][data-terminal-id="${agentId}"]`;
const COLLAPSED_PROJECT_TOGGLE = 'aside.board-sidebar [data-testid^="project-row-"] [aria-expanded="false"]';

/**
 * Expands collapsed sidebar project rows (#457) until `agent-open-<agentId>` becomes visible.
 * Does nothing when the button is already visible (overview project list or an already expanded project).
 */
async function revealAgentOpenButton(page: Page, agentId: string): Promise<void> {
  const button = page.getByTestId(`agent-open-${agentId}`).filter({ visible: true }).first();
  await vi.waitFor(async () => {
    if ((await button.count()) > 0) return;
    const collapsed = page.locator(COLLAPSED_PROJECT_TOGGLE);
    while ((await collapsed.count()) > 0) {
      await collapsed.first().click();
      if ((await button.count()) > 0) return;
    }
    expect(await button.count(), `agent-open-${agentId} is visible`).toBeGreaterThan(0);
  }, { timeout: 8_000, interval: 50 });
}

/** Opens the conversation of `agentId` (its `agent-open-*` button) and waits for the left column and the conversation. */
export async function openConversation(page: Page, agentId: string): Promise<void> {
  await revealAgentOpenButton(page, agentId);
  await page.getByTestId(`agent-open-${agentId}`).filter({ visible: true }).first().click();
  await page.locator("aside.board-sidebar").waitFor({ state: "visible", timeout: 8_000 });
  await page.getByTestId("conversation-view").waitFor({ state: "visible", timeout: 8_000 });
}

const ShownSchema = z.object({ row: z.string().nullable(), head: z.string().nullable(), ariaLabels: z.array(z.string()), notices: z.array(z.string()) });
export type Shown = z.infer<typeof ShownSchema>;

/** What the page shows now: the row of `agentId`, the open conversation's head, every aria-label, every notice. */
export async function readShown(page: Page, agentId: string): Promise<Shown> {
  const raw: unknown = await page.evaluate(`(() => {
    const norm = (s) => s.replace(/\\s+/g, " ").trim();
    const seen = (el) => el.checkVisibility({ visibilityProperty: true });
    const row = document.querySelector(${JSON.stringify(rowSelector(agentId))});
    let rowText = null;
    if (row !== null) {
      const parts = [];
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        const host = n.parentElement;
        if (host !== null && host.closest('[role="treeitem"]') === row && seen(host)) parts.push(n.data);
      }
      rowText = norm(parts.join(" "));
    }
    const view = document.querySelector('[data-testid="conversation-view"]');
    const stop = view === null ? null : view.querySelector('[data-testid="stop-agent-button"]');
    let head = stop;
    while (head !== null && head.querySelector('[data-testid="detail-back-button"]') === null) head = head.parentElement;
    const ariaLabels = [...document.querySelectorAll("[aria-label]")].map((el) => el.getAttribute("aria-label") ?? "");
    const notices = [...document.querySelectorAll('[role="alert"], [role="status"]')].filter(seen).map((el) => norm(el.textContent ?? "")).filter((t) => t !== "");
    return { row: rowText, head: head === null ? null : norm(head.innerText), ariaLabels, notices };
  })()`);
  return ShownSchema.parse(raw);
}

const FOCUS_IS_EDITABLE = `(() => {
  const el = document.activeElement;
  return el !== null && el.matches("input, textarea, [contenteditable]:not([contenteditable='false'])");
})()`;

/** Clicks the rename control of `agentId`'s left-column row, replaces the text in the focused field with `name`, presses Enter. */
export async function renameInSidebar(page: Page, agentId: string, name: string, control: RegExp): Promise<void> {
  const row = page.locator(rowSelector(agentId));
  await row.hover({ timeout: 5_000 });
  await row.getByRole("button", { name: control }).first().click({ timeout: 4_000 });
  const field = page.locator(":focus");
  await vi.waitFor(async () => {
    const editable = z.boolean().parse(await page.evaluate(FOCUS_IS_EDITABLE));
    expect(editable, "clicking the rename control puts the focus into an editable field").toBe(true);
  }, WAIT);
  await field.fill(name);
  await field.press("Enter");
}

/** Waits until the row of `agentId` (and, with `inHead`, the open conversation's head) shows `name`. */
export async function expectNameShown(page: Page, agentId: string, name: string | RegExp, inHead: boolean): Promise<Shown> {
  let last: Shown | null = null;
  const has = (text: string | null): boolean => text !== null && (typeof name === "string" ? text.includes(name) : name.test(text));
  await vi.waitFor(async () => {
    last = await readShown(page, agentId);
    expect(has(last.row), `left-column row ${agentId} shows ${String(name)}: ${JSON.stringify(last.row)}`).toBe(true);
    expect(!inHead || has(last.head), `conversation head shows ${String(name)}: ${JSON.stringify(last.head)}`).toBe(true);
  }, WAIT);
  return ShownSchema.parse(last);
}

/** Label keys herdr-core was asked to set to `value` on `terminal` (the seen label excluded). */
export function keysWrittenWith(core: FakeNameCore, terminal: string, value: string): readonly string[] {
  const keys = core.labelCalls.filter((call) => call.terminal === terminal)
    .flatMap((call) => Object.entries(call.labels).filter(([key, v]) => v === value && key !== "herdr.seen").map(([key]) => key));
  return [...new Set(keys)];
}

/** Whether ADR 0024 names `key` as code (in backticks). */
export function adr0024Names(key: string): boolean {
  const file = readdirSync(ADR_DIR).find((name) => name.startsWith("0024-"));
  if (file === undefined) throw new Error("ADR 0024 not found");
  return readFileSync(join(ADR_DIR, file), "utf8").includes(`\`${key}\``);
}
