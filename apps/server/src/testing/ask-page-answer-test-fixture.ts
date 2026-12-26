import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contractParts, type ProjectSummary } from "@orca-board/contract";
import type { BrowserContextOptions, Locator, Page, Route } from "playwright-core";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import type { PushFetchFn } from "../adapters/web-push-http.ts";
import {
  bootWithBoardClock, bootWithDistCleanup, mintBoardPairingCode, resolvePrebuiltBoardDist, withBoardBrowserContext,
} from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer } from "../index.ts";
import { REPO_PROJECT_ID, SceneCore, terminal } from "../service/board-activity-1124-test-fixture.ts";
import { FAST_RULES } from "./alerts-server-test-fixture.ts";

const PROJECT_ID = REPO_PROJECT_ID;
export const APPROVAL_TERMINAL_PREFIX = "pending-approval-ai-";
export const GROUP_A = "wg-1844-aaaaaa";
export const DISPATCH_GROUP = "dispatch";
export const UNDO_SECONDS = 10;
const SERVER_START_ISO = "2026-12-25T10:00:00.000Z";
export const SERVER_START_MS = Date.parse(SERVER_START_ISO);
const { WorkOverviewSchema } = contractParts["work-groups/overview"].values;
const {
  AnswerWorkGroupOutputSchema,
  CheckAnswerOutputSchema,
  ListAsksOutputSchema,
  UndoAnswerOutputSchema,
} = contractParts["work-groups/answer"].values;

export interface AskDevice {
  readonly touch: boolean;
  readonly context: BrowserContextOptions;
}

export const IPHONE_DEVICE: AskDevice = {
  touch: true,
  context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, locale: "zh-CN" },
};

export const SMALL_PHONE_DEVICE: AskDevice = {
  touch: true,
  context: { viewport: { width: 320, height: 568 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, locale: "en" },
};

export const DESKTOP_DEVICE: AskDevice = {
  touch: false,
  context: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "zh-CN" },
};

interface OptionEffect {
  readonly costsMoney: boolean;
  readonly sendsOut: boolean;
  readonly irreversible: boolean;
}

interface FakeAskPending {
  readonly text: string;
  readonly by: { readonly kind: "owner"; readonly terminalId: null };
  readonly version: number;
  readonly acceptedAt: string;
  readonly sendAt: string;
  readonly toLiaison: boolean;
}

interface FakeAskUnsent {
  readonly text: string;
  readonly acceptedAt: string;
  readonly reason: "question_changed" | "nobody_left" | "send_failed";
}

interface FakeAskCheck {
  readonly askedAt: string;
  readonly notFoundAt: string | null;
  readonly notFoundText: string | null;
}

interface FakeAskAnswer {
  readonly at: string;
  readonly by: { readonly kind: "owner"; readonly terminalId: null };
  readonly text: string;
  readonly via: "sent" | "received";
  readonly deliveredTo: string | null;
  readonly viaLiaison: boolean;
  readonly copiedToLiaison: boolean;
}

interface FakeInboxAsk {
  readonly question: string;
  readonly options: readonly string[];
  readonly recommendation: string;
  readonly reason: string;
  readonly ifUndecided?: string;
  readonly needs?: "decide" | "act";
  readonly steps?: readonly string[];
  readonly device?: "phone" | "computer" | "any";
  readonly optionEffects?: readonly (OptionEffect | null)[];
  readonly version: number;
  readonly since: string;
  readonly fromLead: boolean;
  readonly issueNumber: number | null;
  readonly projectId: string | null;
}

interface FakeInboxEntry {
  readonly id: string;
  readonly seq: number;
  readonly time: string;
  readonly from: string;
  readonly role: string;
  readonly kind: "decide";
  readonly summary: string;
  readonly links: readonly string[];
  readonly read: boolean;
  readonly ask: FakeInboxAsk;
  pending?: FakeAskPending;
  unsent?: FakeAskUnsent;
  check?: FakeAskCheck;
  answer?: FakeAskAnswer;
  supersededBy?: string;
}

export interface FakeAskItem {
  readonly groupId: string;
  readonly projectId: string | null;
  readonly entry: FakeInboxEntry;
}

interface SentDelivery {
  readonly groupId: string;
  readonly entryId: string;
  readonly version: number;
  readonly to: string;
  readonly text: string;
  readonly viaLiaison: boolean;
  readonly at: string;
}

interface FakeAskRequestLog {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

export const EFFECTS = {
  safe: { costsMoney: false, sendsOut: false, irreversible: false },
  cost: { costsMoney: true, sendsOut: false, irreversible: false },
  external: { costsMoney: false, sendsOut: true, irreversible: false },
  irreversible: { costsMoney: false, sendsOut: false, irreversible: true },
} as const satisfies Readonly<Record<string, OptionEffect>>;

export function makeAskItem(
  id: string,
  overrides: Partial<FakeInboxAsk> & {
    readonly groupId?: string;
    readonly from?: string;
    readonly time?: string;
    readonly entryFields?: Partial<FakeInboxEntry>;
  } = {},
): FakeAskItem {
  const { groupId = GROUP_A, from = "t1", time = "2026-12-25T09:50:00.000Z", entryFields = {}, ...askOverrides } = overrides;
  const seq = Number(id.split("#")[1] ?? "1");
  const ask: FakeInboxAsk = {
    question: "Default question: which step next?",
    options: ["Option A", "Option B"],
    recommendation: "Option B",
    reason: "Lower risk",
    ifUndecided: "Work waits here",
    needs: "decide",
    optionEffects: [EFFECTS.safe, EFFECTS.safe],
    version: 1,
    since: time,
    fromLead: from === "t1",
    issueNumber: 1844,
    projectId: PROJECT_ID,
    ...askOverrides,
  };
  return {
    groupId,
    projectId: ask.projectId,
    entry: {
      id, seq, time, from, role: from === "t9" ? "dispatcher" : "lead", kind: "decide",
      summary: `${ask.question} -> ${ask.recommendation}`, links: [], read: false, ask,
      ...entryFields,
    },
  };
}

const AnswerBodySchema = z.object({
  groupId: z.string().optional(),
  entryId: z.string(),
  text: z.string(),
  version: z.number().int().min(1).optional(),
  undoable: z.boolean().optional(),
  toLiaison: z.boolean().optional(),
  received: z.boolean().optional(),
  notFound: z.boolean().optional(),
});

const EntryRefBodySchema = z.object({ groupId: z.string(), entryId: z.string() });

class FakeAskBackend {
  nowMs = SERVER_START_MS;
  items: FakeAskItem[];
  unreadable: (string | { readonly groupId: string | null; readonly doc: "inbox" | "roster" | "index" })[] = [];
  overviewWaitingMode: "ok" | "gaps" | "unavailable" = "ok";
  asksReadError = false;
  readonly aliveTerminals = new Set<string>(["t1", "t2", "t8", "t9"]);
  failNextSend = false;
  readonly sentDeliveries: SentDelivery[] = [];
  readonly requests: FakeAskRequestLog[] = [];

  constructor(initialItems: readonly FakeAskItem[]) {
    this.items = initialItems.map((item) => structuredClone(item));
  }

  nowIso(): string { return new Date(this.nowMs).toISOString(); }

  private findItem(groupId: string | undefined, entryId: string): FakeAskItem | undefined {
    return this.items.find((item) => (groupId === undefined || item.groupId === groupId) && item.entry.id === entryId);
  }

  private isWaiting(item: FakeAskItem): boolean {
    return item.entry.answer === undefined && item.entry.supersededBy === undefined;
  }

  private deliverEntry(item: FakeAskItem, text: string, version: number, acceptedAt: string, toLiaison: boolean): FakeInboxEntry {
    const entry = item.entry;
    if (entry.supersededBy !== undefined) {
      const latest = this.findItem(item.groupId, entry.supersededBy);
      delete entry.pending;
      if (latest !== undefined && latest.entry.answer === undefined) {
        latest.entry.unsent = { text, acceptedAt, reason: "question_changed" };
      }
      return latest?.entry ?? entry;
    }
    if (entry.ask.version !== version) {
      delete entry.pending;
      entry.unsent = { text, acceptedAt, reason: "question_changed" };
      return entry;
    }
    const target = toLiaison ? "t8" : entry.from;
    if (!this.aliveTerminals.has(target)) {
      delete entry.pending;
      entry.unsent = { text, acceptedAt, reason: "nobody_left" };
      return entry;
    }
    if (this.failNextSend) {
      this.failNextSend = false;
      delete entry.pending;
      entry.unsent = { text, acceptedAt, reason: "send_failed" };
      return entry;
    }
    const at = this.nowIso();
    this.sentDeliveries.push({ groupId: item.groupId, entryId: entry.id, version, to: `m1:${target}`, text, viaLiaison: toLiaison, at });
    delete entry.pending;
    delete entry.unsent;
    delete entry.check;
    entry.answer = {
      at, by: { kind: "owner", terminalId: null }, text, via: "sent",
      deliveredTo: `m1:${target}`, viaLiaison: toLiaison, copiedToLiaison: !toLiaison && entry.from !== "t8",
    };
    return entry;
  }

  advance(ms: number): void {
    this.nowMs += ms;
    for (const item of this.items) {
      const pending = item.entry.pending;
      if (pending !== undefined && Date.parse(pending.sendAt) <= this.nowMs) {
        this.deliverEntry(item, pending.text, pending.version, pending.acceptedAt, pending.toLiaison);
      }
    }
  }

  supersede(oldEntryId: string, newItem: FakeAskItem): void {
    const oldItem = this.findItem(undefined, oldEntryId);
    if (oldItem !== undefined) oldItem.entry.supersededBy = newItem.entry.id;
    this.items.push(structuredClone(newItem));
  }

  private listAsksResponse(): z.infer<typeof ListAsksOutputSchema> {
    const waiting = this.items
      .filter((item) => this.isWaiting(item))
      .sort((a, b) => Date.parse(a.entry.ask.since) - Date.parse(b.entry.ask.since));
    return ListAsksOutputSchema.parse({
      now: this.nowIso(),
      items: waiting,
      unreadable: this.unreadable.map((entry) => (typeof entry === "string" ? { groupId: entry, doc: "inbox" as const } : entry)),
    });
  }

  private overviewResponse(): z.infer<typeof WorkOverviewSchema> {
    const waitingItems = this.items.filter((item) => this.isWaiting(item)).map((item) => ({
      id: `report/${item.entry.id.replace(/[^A-Za-z0-9_-]/gu, "_")}`,
      kind: "answer" as const,
      unrecorded: false,
      question: item.entry.ask.question,
      issue: item.entry.ask.issueNumber === null ? null : {
        projectId: PROJECT_ID, projectName: "orca-board", number: item.entry.ask.issueNumber, title: `Issue #${String(item.entry.ask.issueNumber)}`,
      },
      agentName: item.entry.from === "t9" ? "Dispatcher" : "Lead",
      since: item.entry.ask.since,
      target: { type: "agent" as const, agentId: `m1:${item.entry.from}` },
    }));
    const emptyBlock = { status: "ok" as const, items: [], gaps: [], unrecordedCount: 0 };
    const waiting = this.overviewWaitingMode === "unavailable"
      ? {
          status: "unavailable" as const,
          gaps: [{ source: "github" as const, projectId: null, githubReason: "failed" as const }],
        }
      : {
          status: "ok" as const,
          items: waitingItems,
          gaps: this.overviewWaitingMode === "gaps"
            ? [{ source: "inbox" as const, projectId: null, githubReason: null }]
            : [],
          unrecordedCount: 0,
          beforeUpdate: [],
        };
    return WorkOverviewSchema.parse({
      generatedAt: this.nowIso(),
      waiting,
      inProgress: emptyBlock, queued: emptyBlock, justMerged: emptyBlock,
    });
  }

  private handleAnswer(body: unknown): { readonly status: number; readonly json: unknown } {
    const parsed = AnswerBodySchema.safeParse(body);
    if (!parsed.success) return { status: 400, json: { code: "INVALID_INPUT", message: "invalid answer input" } };
    const input = parsed.data;
    const item = this.findItem(input.groupId, input.entryId);
    if (item === undefined) return { status: 404, json: { code: "NOT_FOUND", message: "entry not found" } };
    if (item.entry.answer !== undefined) return { status: 200, json: AnswerWorkGroupOutputSchema.parse({ status: "already_answered", entry: item.entry }) };
    if (item.entry.supersededBy !== undefined) {
      const latest = this.findItem(item.groupId, item.entry.supersededBy);
      return { status: 200, json: AnswerWorkGroupOutputSchema.parse({ status: "superseded", entry: latest?.entry ?? item.entry }) };
    }
    if (input.version !== undefined && input.version !== item.entry.ask.version) {
      return { status: 200, json: AnswerWorkGroupOutputSchema.parse({ status: "superseded", entry: item.entry }) };
    }
    if (input.undoable === true) {
      if (item.entry.pending !== undefined) return { status: 200, json: AnswerWorkGroupOutputSchema.parse({ status: "pending", entry: item.entry }) };
      const target = input.toLiaison === true ? "t8" : item.entry.from;
      if (!this.aliveTerminals.has(target)) return { status: 503, json: { code: "BACKEND_UNAVAILABLE", message: "nobody left" } };
      const acceptedAt = this.nowIso();
      const sendAt = new Date(this.nowMs + UNDO_SECONDS * 1_000).toISOString();
      delete item.entry.unsent;
      item.entry.pending = {
        text: input.text, by: { kind: "owner", terminalId: null }, version: item.entry.ask.version,
        acceptedAt, sendAt, toLiaison: input.toLiaison === true,
      };
      return { status: 200, json: AnswerWorkGroupOutputSchema.parse({ status: "pending", entry: item.entry }) };
    }
    const delivered = this.deliverEntry(item, input.text, item.entry.ask.version, this.nowIso(), input.toLiaison === true);
    if (delivered.unsent !== undefined) return { status: 503, json: { code: "BACKEND_UNAVAILABLE", message: delivered.unsent.reason } };
    return { status: 200, json: AnswerWorkGroupOutputSchema.parse({ status: "answered", entry: delivered }) };
  }

  private handleUndo(body: unknown): { readonly status: number; readonly json: unknown } {
    const parsed = EntryRefBodySchema.safeParse(body);
    if (!parsed.success) return { status: 400, json: { code: "INVALID_INPUT", message: "invalid undo input" } };
    const item = this.findItem(parsed.data.groupId, parsed.data.entryId);
    if (item === undefined) return { status: 404, json: { code: "NOT_FOUND", message: "entry not found" } };
    if (item.entry.answer !== undefined) return { status: 200, json: UndoAnswerOutputSchema.parse({ status: "already_answered", entry: item.entry }) };
    if (item.entry.pending === undefined) return { status: 200, json: UndoAnswerOutputSchema.parse({ status: "nothing_pending", entry: item.entry }) };
    delete item.entry.pending;
    return { status: 200, json: UndoAnswerOutputSchema.parse({ status: "undone", entry: item.entry }) };
  }

  private handleCheck(body: unknown): { readonly status: number; readonly json: unknown } {
    const parsed = EntryRefBodySchema.safeParse(body);
    if (!parsed.success) return { status: 400, json: { code: "INVALID_INPUT", message: "invalid check input" } };
    const item = this.findItem(parsed.data.groupId, parsed.data.entryId);
    if (item === undefined) return { status: 404, json: { code: "NOT_FOUND", message: "entry not found" } };
    if (item.entry.pending !== undefined) return { status: 400, json: { code: "INVALID_INPUT", message: "undo pending answer first" } };
    if (item.entry.answer !== undefined) return { status: 200, json: CheckAnswerOutputSchema.parse({ entry: item.entry }) };
    item.entry.check = { askedAt: this.nowIso(), notFoundAt: null, notFoundText: null };
    return { status: 200, json: CheckAnswerOutputSchema.parse({ entry: item.entry }) };
  }

  async attach(page: Page): Promise<void> {
    await page.route("**/work-overview", async (route: Route) => {
      this.requests.push({ path: "/work-overview", method: route.request().method(), body: null });
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(this.overviewResponse()) });
    });
    await page.route("**/work-groups/asks", async (route: Route) => {
      this.requests.push({ path: "/work-groups/asks", method: route.request().method(), body: null });
      if (this.asksReadError) {
        await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "BACKEND_UNAVAILABLE", message: "asks unreadable" }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(this.listAsksResponse()) });
    });
    await page.route("**/work-groups/answer", async (route: Route) => {
      const body: unknown = route.request().postDataJSON();
      this.requests.push({ path: "/work-groups/answer", method: route.request().method(), body });
      const res = this.handleAnswer(body);
      await route.fulfill({ status: res.status, contentType: "application/json", body: JSON.stringify(res.json) });
    });
    await page.route("**/work-groups/answer/undo", async (route: Route) => {
      const body: unknown = route.request().postDataJSON();
      this.requests.push({ path: "/work-groups/answer/undo", method: route.request().method(), body });
      const res = this.handleUndo(body);
      await route.fulfill({ status: res.status, contentType: "application/json", body: JSON.stringify(res.json) });
    });
    await page.route("**/work-groups/answer/check", async (route: Route) => {
      const body: unknown = route.request().postDataJSON();
      this.requests.push({ path: "/work-groups/answer/check", method: route.request().method(), body });
      const res = this.handleCheck(body);
      await route.fulfill({ status: res.status, contentType: "application/json", body: JSON.stringify(res.json) });
    });
  }
}

const NO_PUSH: PushFetchFn = () => Promise.reject(new Error("no push in ask-page test"));
const NO_SESSION: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
const RESOLVER = {
  resolveProject: (): Promise<ProjectSummary> => Promise.resolve({ kind: "remote_repo", id: PROJECT_ID, machineCode: null, name: "orca-board" }),
  lookupRemoteRepo: (): Promise<string> => Promise.resolve("github.com/acme/orca-board"),
  clearCache: (): void => undefined,
};

function makeTerminals(approvalCount: number, hasLoginAi: boolean): HerdrTerminal[] {
  const working: HerdrStatus = { state: "working", app: "claude-code", msg: "Running checks" };
  const permission: HerdrStatus = { state: "blocked", app: "claude-code", kind: "permission", msg: "Allow rm -rf?" };
  const choice: HerdrStatus = { state: "blocked", app: "claude-code", kind: "question", msg: "Which option?" };
  const list: HerdrTerminal[] = [
    terminal("t1", { name: "lead-t1", cwd: "/work/lead", pid: 8101, status: working, status_ms: SERVER_START_MS - 60_000 }),
    terminal("t8", { name: "liaison-t8", cwd: "/work/liaison", pid: 8108, status: working, status_ms: SERVER_START_MS - 60_000 }),
  ];
  if (hasLoginAi) {
    const login: HerdrStatus = { state: "blocked", app: "claude-code", kind: "auth", msg: "Sign in" };
    list.push(terminal("tl", { name: "login-ai", cwd: "/work/login", pid: 8300, status: login, status_ms: SERVER_START_MS - 30_000 }));
  }
  for (let i = 0; i < approvalCount; i += 1) {
    list.push(terminal(`ta${String(i + 1)}`, {
      name: `${APPROVAL_TERMINAL_PREFIX}${String(i + 1)}`, cwd: `/work/approval-${String(i + 1)}`, pid: 8200 + i,
      status: i === 0 ? permission : choice, status_ms: SERVER_START_MS - 30_000,
    }));
  }
  return list;
}

export interface AskPageEnv {
  readonly backend: FakeAskBackend;
  readonly withPage: (
    device: AskDevice,
    fn: (page: Page) => Promise<void>,
    options?: { readonly locale?: "zh-CN" | "en"; readonly installClock?: boolean },
  ) => Promise<void>;
  readonly withTwoPages: (
    device: AskDevice,
    fn: (first: Page, second: Page) => Promise<void>,
    options?: { readonly locale?: "zh-CN" | "en" },
  ) => Promise<void>;
  readonly press: (target: Locator, device: AskDevice) => Promise<void>;
}

async function prepareBoardPage(page: Page, server: RunningServer, backend: FakeAskBackend, installClock: boolean): Promise<void> {
  if (installClock) await page.clock.install({ time: SERVER_START_MS });
  await backend.attach(page);
  await page.goto(`${server.baseUrl}/#code=${encodeURIComponent(await mintBoardPairingCode(server))}`);
  await page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"], [data-testid="board-empty"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
}

export async function withAskPageBoard(
  initialItems: readonly FakeAskItem[],
  body: (env: AskPageEnv) => Promise<void>,
  options: { readonly approvalCount?: number; readonly hasLoginAi?: boolean } = {},
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "orca-ask-page-"));
  const core = new SceneCore(makeTerminals(options.approvalCount ?? 0, options.hasLoginAi ?? false));
  const envVars = {
    ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", ORCA_TAILSCALE_BIN: join(root, "no-tailscale"),
    XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data"),
  };
  let server: RunningServer | null = null;
  const backend = new FakeAskBackend(initialItems);
  try {
    const dist = await resolvePrebuiltBoardDist();
    server = await bootWithDistCleanup(dist, (boardDistDir) => bootWithBoardClock((now) => startServer({
      boardDistDir, now, configOptions: { env: envVars, homeDir: join(root, "home") },
      herdrClient: core.client, herdrDispatch: core.base.dispatch,
      projectResolver: RESOLVER, sessionLocator: NO_SESSION, alerts: { pushFetch: NO_PUSH, rules: FAST_RULES },
    })));
    const liveServer = server;
    const press = (target: Locator, device: AskDevice): Promise<void> => (device.touch ? target.tap() : target.click());
    const withPage: AskPageEnv["withPage"] = async (device, fn, opts = {}) => {
      await withBoardBrowserContext({ ...device.context, locale: opts.locale ?? "zh-CN" }, async (context) => {
        const page = await context.newPage();
        await prepareBoardPage(page, liveServer, backend, opts.installClock ?? false);
        await fn(page);
      });
    };
    const withTwoPages: AskPageEnv["withTwoPages"] = async (device, fn, opts = {}) => {
      const ctxOpts = { ...device.context, locale: opts.locale ?? "zh-CN" };
      await withBoardBrowserContext(ctxOpts, async (firstCtx) => {
        await withBoardBrowserContext(ctxOpts, async (secondCtx) => {
          const first = await firstCtx.newPage();
          const second = await secondCtx.newPage();
          await prepareBoardPage(first, liveServer, backend, false);
          await prepareBoardPage(second, liveServer, backend, false);
          await fn(first, second);
        });
      });
    };
    await body({ backend, withPage, withTwoPages, press });
  } finally {
    await server?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

const HorizontalOverflowSchema = z.object({ scrollWidth: z.number(), clientWidth: z.number() });

export async function openAskPageFromOverview(page: Page, device: AskDevice, press: (t: Locator, d: AskDevice) => Promise<void>, viewAllName: RegExp): Promise<void> {
  const overviewBtn = page.getByRole("button", { name: /^(?:总览(?:\s*(?:\d+|至少\s*\d+|查不到))?|Work(?:\s*(?:\d+|At least\s*\d+|Unavailable))?|返回总览|Back to overview)$/u }).filter({ visible: true }).first();
  await overviewBtn.waitFor({ state: "visible", timeout: 5_000 });
  await press(overviewBtn, device);
  const viewAll = page.getByRole("button", { name: viewAllName }).filter({ visible: true }).first();
  await viewAll.waitFor({ state: "visible", timeout: 5_000 });
  await press(viewAll, device);
  await page.getByRole("heading", { name: /等你定|Waiting on you/u }).filter({ visible: true }).first().waitFor({ state: "visible", timeout: 5_000 });
}

export async function readHorizontalOverflow(page: Page): Promise<{ readonly scrollWidth: number; readonly clientWidth: number }> {
  const raw: unknown = await page.evaluate("({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })");
  return HorizontalOverflowSchema.parse(raw);
}

export async function readPlaceholderOverflow(page: Page): Promise<{ readonly scrollWidth: number; readonly clientWidth: number }> {
  const raw: unknown = await page.evaluate(`(() => {
    const input = [...document.querySelectorAll('[data-testid="ask-card"] input')].find((el) => el.offsetParent !== null);
    const style = getComputedStyle(input);
    const canvas = document.createElement("canvas").getContext("2d");
    canvas.font = style.font;
    return {
      scrollWidth: canvas.measureText(input.placeholder).width,
      clientWidth: input.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
    };
  })()`);
  return HorizontalOverflowSchema.parse(raw);
}

export async function readElementOverflow(locator: Locator): Promise<{ readonly scrollWidth: number; readonly clientWidth: number }> {
  const raw: unknown = await locator.evaluate((el: { readonly scrollWidth: number; readonly clientWidth: number }) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  return HorizontalOverflowSchema.parse(raw);
}

declare function getComputedStyle(elt: unknown): { readonly fontSize: string };

export async function readInputFontSizePx(locator: Locator): Promise<number> {
  const raw: unknown = await locator.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  return z.number().parse(raw);
}

export async function readTouchTargetMinPx(locator: Locator): Promise<{ readonly width: number; readonly height: number }> {
  const box = await locator.boundingBox();
  if (box === null) return { width: 0, height: 0 };
  return { width: box.width, height: box.height };
}
