import {
  ListQuestionsOutputSchema,
  type ListQuestionsOutput,
  type PendingQuestion,
} from "@orca-board/contract";
import type { Page } from "playwright-core";
import { z } from "zod";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import { U18_AGENTS, U18_MACHINE_LOGIN_REASON } from "./board-u18-test-fixture.ts";

const BoxSchema = z.object({
  left: z.number(),
  top: z.number(),
  right: z.number(),
  bottom: z.number(),
  width: z.number(),
  height: z.number(),
});

const LockGeometrySchema = z.object({
  composerTextareaCount: z.number(),
  lockBannerCount: z.number(),
  lockBannerText: z.string(),
  lockBannerBox: BoxSchema.nullable(),
  reasonFound: z.boolean(),
  reasonBelowNotice: z.boolean(),
  questionCardCount: z.number(),
  loginNoticeCardCount: z.number(),
  approvalDockCount: z.number(),
  askUserDockCount: z.number(),
  headerBox: BoxSchema,
  innerHeight: z.number(),
  scrollHeight: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  scrollY: z.number(),
  viewportMeta: z.string(),
});

const LongAskKeyboardGeoSchema = z.object({
  headerBox: BoxSchema,
  dockBox: BoxSchema,
  otherInputBox: BoxSchema.nullable(),
  submitBox: BoxSchema.nullable(),
  shellHeight: z.number(),
  scrollWidth: z.number(),
  clientWidth: z.number(),
  scrollY: z.number(),
});

export type U18LockGeometry = z.infer<typeof LockGeometrySchema>;
export type U18LongAskKeyboardGeo = z.infer<typeof LongAskKeyboardGeoSchema>;

export const U18_LONG_ASK_ID = "q:u18_long_ask_m1_t1";
export const U18_LONG_ASK_TITLE = "Choose the deployment rollout plan for all regional clusters before enabling traffic?";
export const U18_OFFLINE_APPROVAL_ID = "q:u18_offline_approval_m3_t2";
export const U18_OFFLINE_ASK_ID = "q:u18_offline_ask_m3_t3";

export function withReplacedQuestions(
  base: ListQuestionsOutput,
  questions: readonly PendingQuestion[],
): ListQuestionsOutput {
  const groups = questions.length > 0
    ? [{
        projectId: questions[0]?.projectId ?? null,
        projectName: questions[0]?.projectName ?? null,
        oldestAskedAt: questions[0]?.askedAt ?? "2026-12-18T08:01:00.000Z",
        questions: [...questions],
      }]
    : [];
  return ListQuestionsOutputSchema.parse({
    serverTime: base.serverTime,
    totalCount: questions.length,
    questions: [...questions],
    groups,
  });
}

export function makeMachineLoginQuestion(questionNumber: number): PendingQuestion {
  return {
    id: "q:login_machine_m2",
    questionNumber,
    source: "observed",
    answerableOnBoard: false,
    kind: "login",
    agentId: null,
    agentName: null,
    provider: null,
    machineCode: "m2",
    machineLabel: "box2",
    projectId: null,
    projectName: null,
    isWorkerRole: false,
    askedAt: "2026-12-18T08:02:00.000Z",
    login: { scope: "machine", reason: U18_MACHINE_LOGIN_REASON },
  };
}

export function makeOfflineApprovalQuestion(questionNumber: number): PendingQuestion {
  return {
    id: U18_OFFLINE_APPROVAL_ID,
    questionNumber,
    source: "hook",
    answerableOnBoard: true,
    kind: "approval",
    agentId: U18_AGENTS.offlineApproval.id,
    agentName: U18_AGENTS.offlineApproval.name,
    provider: "claude_code",
    machineCode: "m3",
    machineLabel: "box3",
    projectId: null,
    projectName: null,
    isWorkerRole: false,
    askedAt: "2026-12-18T08:03:00.000Z",
    approval: {
      toolName: "Bash",
      summary: "Run database migration on box3",
      command: "pnpm db:migrate",
      inputPreview: null,
      suggestions: [],
    },
  };
}

export function makeOfflineAskQuestion(questionNumber: number): PendingQuestion {
  return {
    id: U18_OFFLINE_ASK_ID,
    questionNumber,
    source: "hook",
    answerableOnBoard: true,
    kind: "ask_user",
    agentId: U18_AGENTS.offlineAsk.id,
    agentName: U18_AGENTS.offlineAsk.name,
    provider: "claude_code",
    machineCode: "m3",
    machineLabel: "box3",
    projectId: null,
    projectName: null,
    isWorkerRole: false,
    askedAt: "2026-12-18T08:04:00.000Z",
    askUser: {
      items: [{
        question: "Pick target environment on box3",
        multiSelect: false,
        allowFreeText: true,
        options: [
          { label: "Staging", recommended: true },
          { label: "Canary" },
        ],
      }],
    },
  };
}

export function makeLongAskUserQuestion(questionNumber: number): PendingQuestion {
  const options = [
    { label: "Option 1: Phased canary rollout", description: "Shift 5% traffic first, wait 15 minutes for latency and error checks, then continue step by step.", recommended: true },
    { label: "Option 2: Single region soak", description: "Deploy only to the primary region and keep all secondary clusters pinned to the previous build." },
    { label: "Option 3: Blue-green switchover", description: "Provision a full parallel fleet, verify warm caches and database pools, then flip DNS all at once." },
    { label: "Option 4: Shadow traffic replay", description: "Mirror live read requests to the candidate build for 30 minutes without serving external responses." },
    { label: "Option 5: Maintenance window cutover", description: "Pause background queues, run schema checks, and update all cluster nodes in a single batch." },
    { label: "Option 6: Local dry-run validation only", description: "Keep production untouched and emit a full compatibility diff report for manual review first." },
  ];
  return {
    id: U18_LONG_ASK_ID, questionNumber, source: "hook", answerableOnBoard: true, kind: "ask_user",
    agentId: U18_AGENTS.idle.id, agentName: U18_AGENTS.idle.name, provider: "claude_code",
    machineCode: "m1", machineLabel: null, projectId: null, projectName: null, isWorkerRole: false,
    askedAt: "2026-12-18T08:05:00.000Z",
    askUser: { items: [{ question: U18_LONG_ASK_TITLE, multiSelect: false, allowFreeText: true, options }] },
  };
}

export async function setU18SafeAndVisualViewport(
  page: Page,
  opts: { readonly top?: number; readonly bottom?: number; readonly vvHeight?: number },
): Promise<void> {
  await page.evaluate(`((o) => {
    if (o.top !== undefined) document.documentElement.style.setProperty("--space-safe-top", o.top + "px");
    if (o.bottom !== undefined) document.documentElement.style.setProperty("--space-safe-bottom", o.bottom + "px");
    if (o.vvHeight === undefined) return;
    const vv = window.visualViewport;
    if (!vv) throw new Error("missing window.visualViewport");
    let st = window.__orcaU18VvState;
    if (!st) {
      st = { height: window.innerHeight, offsetTop: 0 };
      window.__orcaU18VvState = st;
      Object.defineProperty(vv, "height", { configurable: true, get: () => st.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => st.offsetTop });
      Object.defineProperty(vv, "pageTop", { configurable: true, get: () => st.offsetTop });
    }
    st.height = o.vvHeight;
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  })(${JSON.stringify(opts)})`);
  await settleFrames(page);
}

export async function readLockGeometry(page: Page, reasonText?: string): Promise<U18LockGeometry> {
  await settleRendering(page);
  const raw: unknown = await page.evaluate(`((reasonNeedle) => {
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none";
    };
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const norm = (s) => (s ?? "").replace(/\\s+/g, " ").trim();
    const view = document.querySelector('[data-testid="conversation-view"]');
    if (!view) throw new Error("missing conversation-view");
    const header = view.querySelector("header");
    if (!header) throw new Error("missing conversation header");
    const banners = [...view.querySelectorAll('[data-testid="composer-lock-banner"]')].filter(shown);
    const banner = banners[0] ?? null;
    let reasonFound = false;
    let reasonBelowNotice = false;
    if (banner && reasonNeedle) {
      const nodes = [...banner.querySelectorAll("p, span, div")].filter((el) => shown(el) && el.closest("button") === null && norm(el.textContent).length > 0);
      const reasonHits = nodes.filter((el) => norm(el.textContent).includes(reasonNeedle));
      const reasonEl = reasonHits.find((el) => !reasonHits.some((o) => o !== el && el.contains(o))) ?? null;
      const noticeHits = nodes.filter((el) => reasonEl !== null && el !== reasonEl && !el.contains(reasonEl) && !reasonEl.contains(el) && norm(el.textContent).length >= 6);
      const noticeEl = noticeHits.find((el) => !noticeHits.some((o) => o !== el && el.contains(o))) ?? null;
      reasonFound = reasonEl !== null;
      if (reasonEl && noticeEl) {
        const rr = reasonEl.getBoundingClientRect();
        const nr = noticeEl.getBoundingClientRect();
        const rf = parseFloat(getComputedStyle(reasonEl).fontSize) || 0;
        const nf = parseFloat(getComputedStyle(noticeEl).fontSize) || 0;
        reasonBelowNotice = rr.top >= nr.bottom - 2 && rf <= nf + 0.5;
      }
    }
    const d = document.documentElement;
    return {
      composerTextareaCount: [...view.querySelectorAll('[data-testid="composer-textarea"]')].filter(shown).length,
      lockBannerCount: banners.length,
      lockBannerText: banner ? norm(banner.innerText || banner.textContent) : "",
      lockBannerBox: banner ? box(banner) : null,
      reasonFound,
      reasonBelowNotice,
      questionCardCount: view.querySelectorAll('[data-testid^="question-card-"]').length,
      loginNoticeCardCount: view.querySelectorAll('[data-testid^="question-login-notice-"]').length,
      approvalDockCount: [...view.querySelectorAll('[data-testid="approval-dock"]')].filter(shown).length,
      askUserDockCount: [...view.querySelectorAll('[data-testid="ask-user-dock"]')].filter(shown).length,
      headerBox: box(header),
      innerHeight: window.innerHeight,
      scrollHeight: d.scrollHeight,
      scrollWidth: d.scrollWidth,
      clientWidth: d.clientWidth,
      scrollY: window.scrollY,
      viewportMeta: document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
    };
  })(${JSON.stringify(reasonText ?? null)})`);
  return LockGeometrySchema.parse(raw);
}

export async function readLongAskKeyboardGeometry(
  page: Page,
  submitTestId: string,
): Promise<U18LongAskKeyboardGeo> {
  await settleFrames(page);
  const raw: unknown = await page.evaluate(`((submitId) => {
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none";
    };
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    const view = document.querySelector('[data-testid="conversation-view"]');
    const shell = document.querySelector(".board-shell");
    const header = view?.querySelector("header") ?? null;
    const dock = view?.querySelector('[data-testid="ask-user-dock"]') ?? null;
    if (!view || !shell || !header || !dock) throw new Error("missing ask-user layout nodes");
    const input = [...dock.querySelectorAll('input[type="text"], input:not([type]), textarea')].find(shown) ?? null;
    const submit = dock.querySelector('[data-testid="' + submitId + '"]');
    const d = document.documentElement;
    return {
      headerBox: box(header),
      dockBox: box(dock),
      otherInputBox: input ? box(input) : null,
      submitBox: submit && shown(submit) ? box(submit) : null,
      shellHeight: shell.getBoundingClientRect().height,
      scrollWidth: d.scrollWidth,
      clientWidth: d.clientWidth,
      scrollY: window.scrollY,
    };
  })(${JSON.stringify(submitTestId)})`);
  return LongAskKeyboardGeoSchema.parse(raw);
}
