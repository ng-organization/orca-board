/// <reference types="vite/client" />
// 密码审批卡的单测夹具：按导出名在 questions/ 里找 AskpassApprovalHost（文件名由做的人定），
// 用可控的 onApprove / onReject 挂起来；密码只用假的。时钟一律是假的，由测试推进。
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode, type ComponentType, type ReactElement } from "react";
import { vi } from "vitest";

export type AskpassFailureReason =
  | "expired" | "rejected" | "cancelled" | "approved" | "unknown" | "invalid_password" | "network";
type AskpassOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: AskpassFailureReason };

export interface AskpassRequest {
  readonly requestId: string;
  readonly program: "sudo" | "ssh-add" | "ssh-keygen";
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly reason: string;
  readonly terminalLabel: string | null;
  readonly prompt: string;
  readonly attempt: number;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

interface AskpassHostProps {
  readonly locale: "zh-CN" | "en";
  readonly requests: readonly AskpassRequest[];
  readonly serverTime: string;
  readonly onApprove: (requestId: string, password: Uint8Array) => Promise<AskpassOutcome>;
  readonly onReject: (requestId: string) => Promise<AskpassOutcome>;
}
type AskpassSnapshot = Pick<AskpassHostProps, "requests"> & Partial<Pick<AskpassHostProps, "locale" | "serverTime">>;

/** 后台时间的起点；请求默认在这之后 41 秒过期。 */
export const SERVER_START = "2026-12-22T10:00:00.000Z";
export const serverTimeAfter = (ms: number): string => new Date(Date.parse(SERVER_START) + ms).toISOString();

const questionModules = import.meta.glob<Record<string, unknown>>(
  ["../../questions/*.ts", "../../questions/*.tsx", "!../../questions/*.test.ts", "!../../questions/*.test.tsx"],
  { eager: true },
);

function isHost(value: unknown): value is ComponentType<AskpassHostProps> {
  return typeof value === "function" || (typeof value === "object" && value !== null && "$$typeof" in value);
}

function loadHost(): ComponentType<AskpassHostProps> {
  const host = Object.values(questionModules).map((mod) => mod["AskpassApprovalHost"]).find((value) => value !== undefined);
  if (!isHost(host)) throw new Error("apps/board/src/questions/ has no module exporting AskpassApprovalHost");
  return host;
}

interface AskpassCall {
  readonly requestId: string;
  readonly settle: (outcome: AskpassOutcome) => Promise<void>;
}
interface ApproveCall extends AskpassCall {
  /** 组件交过来的那块内存本身（不是副本），用来看了结后清没清零。 */
  readonly password: Uint8Array;
  /** 交过来那一刻按 UTF-8 读出的内容。 */
  readonly receivedText: string;
  readonly throwError: () => Promise<void>;
}

interface MountedAskpass {
  readonly container: HTMLElement;
  readonly approvals: readonly ApproveCall[];
  readonly rejections: readonly AskpassCall[];
  readonly update: (next: AskpassSnapshot) => void;
}

/** 推进假时钟，并让 React 和各个 Promise 都跑完。 */
export async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** 设备时钟比后台快（正）或慢（负）多少毫秒。 */
export function startDeviceClock(skewMs = 0): void {
  vi.useFakeTimers({ now: Date.parse(SERVER_START) + skewMs });
}

export function mountAskpass(initial: AskpassSnapshot): MountedAskpass {
  const Host = loadHost();
  const approvals: ApproveCall[] = [];
  const rejections: AskpassCall[] = [];
  const open = (): { readonly promise: Promise<AskpassOutcome>; readonly settle: AskpassCall["settle"]; readonly throwError: () => Promise<void> } => {
    const pending = Promise.withResolvers<AskpassOutcome>();
    return {
      promise: pending.promise,
      settle: async (outcome) => { pending.resolve(outcome); await advance(0); },
      throwError: async () => { pending.reject(new Error("fake transport failure")); await advance(0); },
    };
  };
  const element = (snapshot: AskpassSnapshot): ReactElement => (
    <StrictMode>
      <Host
        locale={snapshot.locale ?? "zh-CN"} requests={snapshot.requests} serverTime={snapshot.serverTime ?? SERVER_START}
        onApprove={(requestId, password) => {
          const { promise, ...controls } = open();
          approvals.push({ requestId, password, receivedText: new TextDecoder().decode(password), ...controls });
          return promise;
        }}
        onReject={(requestId) => {
          const { promise, settle } = open();
          rejections.push({ requestId, settle });
          return promise;
        }}
      />
    </StrictMode>
  );
  const view = render(element(initial));
  return { container: view.container, approvals, rejections, update: (next) => { view.rerender(element(next)); } };
}

export function queryCard(): HTMLElement | null {
  return screen.queryByRole("dialog") ?? screen.queryByRole("alertdialog");
}

export function card(): HTMLElement {
  const found = queryCard();
  if (found === null) throw new Error("no approval dialog on screen");
  return found;
}

export const cardText = (): string => card().textContent;

export function passwordInput(): HTMLInputElement {
  const input = card().querySelector('input[type="password"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("no password input in the approval dialog");
  return input;
}

export function typePassword(value: string): void {
  fireEvent.input(passwordInput(), { target: { value } });
}

export function cardButton(name: string): HTMLButtonElement {
  const button = within(card()).getByRole("button", { name });
  if (!(button instanceof HTMLButtonElement)) throw new Error(`"${name}" is not a <button>`);
  return button;
}

/** 屏幕上所有文字节点（去空白）。 */
export function screenTexts(): readonly string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent?.trim() ?? "";
    if (text !== "") out.push(text);
  }
  return out;
}

function childValues(value: object): readonly unknown[] {
  if (value instanceof Map) return [...value.entries()].flat();
  if (value instanceof Set) return [...value.values()];
  return Object.values(Object.getOwnPropertyDescriptors(value)).map((descriptor): unknown => descriptor.value);
}

/** 从 React 挂载点出发，把它内部保存的 state、props、ref 走一遍，看有没有字符串含 secret（不进 DOM 节点）。 */
export function reactHoldsText(container: HTMLElement, secret: string): boolean {
  const rootKey = Object.keys(container).find((key) => key.startsWith("__reactContainer$"));
  if (rootKey === undefined) throw new Error("container is not a React root");
  const queue: unknown[] = [Reflect.get(container, rootKey)];
  const seen = new Set<unknown>();
  while (queue.length > 0) {
    const value = queue.pop();
    if (typeof value === "string" && value.includes(secret)) return true;
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Node || value === window) continue;
    queue.push(...childValues(value));
  }
  return false;
}
