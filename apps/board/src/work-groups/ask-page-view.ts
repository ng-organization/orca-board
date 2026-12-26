import { t, type Locale, type LocalizedText } from "@orca-board/i18n";

export const COLLAPSE_GUARD_MS = 350;

export interface OptionEffect {
  readonly costsMoney: boolean;
  readonly sendsOut: boolean;
  readonly irreversible: boolean;
}

export type AskUnsentReason =
  | "question_changed"
  | "nobody_left"
  | "no_liaison"
  | "send_failed"
  | "machine_offline"
  | "read_failed";

export interface AskItemView {
  readonly groupId: string;
  readonly entryId: string;
  readonly version: number;
  readonly from: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly recommendation: string;
  readonly ifUndecided?: string;
  readonly needs: "decide" | "act";
  readonly steps?: readonly string[];
  readonly device?: "phone" | "computer" | "any";
  readonly optionEffects?: readonly (OptionEffect | null)[];
  readonly since: string;
  readonly pending?: { readonly text: string; readonly sendAt: string; readonly version: number };
  readonly delivered?: { readonly text: string | null };
  readonly unsent?: {
    readonly text: string;
    readonly reason: AskUnsentReason;
    readonly acceptedAt?: string;
  };
  readonly check?: { readonly askedAt: string; readonly notFoundAt: string | null; readonly notFoundText?: string | null };
}

export interface AskAnswerInput {
  readonly groupId: string;
  readonly entryId: string;
  readonly version: number;
  readonly text: string;
  readonly toLiaison?: boolean;
}

export interface AskEntryRef {
  readonly groupId: string;
  readonly entryId: string;
}

export type AskPickResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "blocked" | "failed" };

export interface AskPageProps {
  readonly locale: Locale;
  readonly serverNow: string;
  readonly items: readonly AskItemView[];
  readonly unreadable: readonly string[];
  readonly approvalsCount: number;
  readonly agentNames?: Readonly<Record<string, string>> | undefined;
  readonly onAnswer: (input: AskAnswerInput) => Promise<void>;
  readonly onUndo: (input: AskEntryRef) => Promise<void>;
  readonly onCheck: (input: AskEntryRef) => Promise<void>;
  readonly onOpenApprovals: () => void;
}

export interface OrderedOption {
  readonly text: string;
  readonly isRecommended: boolean;
  readonly effect: OptionEffect | null;
}

export function askItemKey(item: Pick<AskItemView, "groupId" | "entryId">): string {
  return `${item.groupId}:${item.entryId}`;
}

export function resolveAskSenderLabel(
  from: string,
  agentNames?: Readonly<Record<string, string>>,
): string {
  if (agentNames === undefined) return from;
  const direct = agentNames[from];
  if (direct !== undefined && direct.length > 0) return direct;
  if (!from.includes(":")) {
    const local = agentNames[`m1:${from}`];
    if (local !== undefined && local.length > 0) return local;
  }
  return from;
}

export function orderAskOptions(item: AskItemView): readonly OrderedOption[] {
  const mapped: OrderedOption[] = item.options.map((text, index) => ({
    text,
    isRecommended: text === item.recommendation,
    effect: item.optionEffects?.[index] ?? null,
  }));
  const recommended = mapped.filter((option) => option.isRecommended);
  const others = mapped.filter((option) => !option.isRecommended);
  return [...recommended, ...others];
}

export function optionNeedsConfirm(effect: OptionEffect | null): boolean {
  if (effect === null) return true;
  return effect.costsMoney || effect.sendsOut || effect.irreversible;
}

export function formatOptionRisks(locale: Locale, effect: OptionEffect | null): readonly LocalizedText[] {
  if (effect === null) return [t(locale, "ask_page.risk_unknown")];
  const labels: LocalizedText[] = [];
  if (effect.costsMoney) labels.push(t(locale, "ask_page.risk_cost"));
  if (effect.sendsOut) labels.push(t(locale, "ask_page.risk_external"));
  if (effect.irreversible) labels.push(t(locale, "ask_page.risk_irreversible"));
  return labels;
}

export function formatDeviceLabel(locale: Locale, device: AskItemView["device"]): LocalizedText | null {
  switch (device) {
    case "phone": return t(locale, "ask_page.device_phone");
    case "computer": return t(locale, "ask_page.device_computer");
    case "any": return t(locale, "ask_page.device_any");
    case undefined: return null;
  }
}

export function computeRemainingSeconds(sendAtIso: string, serverNowMs: number): number {
  const sendAtMs = Date.parse(sendAtIso);
  if (!Number.isFinite(sendAtMs) || !Number.isFinite(serverNowMs)) return 0;
  return Math.max(0, Math.ceil((sendAtMs - serverNowMs) / 1_000));
}

function formatUnsentTime(locale: Locale, acceptedAt: string | undefined): string {
  if (acceptedAt === undefined) return "";
  const ms = Date.parse(acceptedAt);
  if (!Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(ms);
}

export function formatUnsentReason(
  locale: Locale,
  unsent: NonNullable<AskItemView["unsent"]>,
): { readonly title: LocalizedText | null; readonly body: LocalizedText } {
  switch (unsent.reason) {
    case "question_changed":
      return {
        title: t(locale, "ask_page.question_updated"),
        body: t(locale, "ask_page.question_updated_body", {
          time: formatUnsentTime(locale, unsent.acceptedAt),
          v: unsent.text,
        }),
      };
    case "nobody_left":
      return {
        title: t(locale, "conversation.delivery_failed"),
        body: t(locale, "ask_page.failed_body", { v: unsent.text }),
      };
    case "no_liaison":
      return {
        title: t(locale, "conversation.delivery_failed"),
        body: t(locale, "ask_page.no_liaison_body", { v: unsent.text }),
      };
    case "machine_offline":
      return {
        title: t(locale, "conversation.delivery_failed"),
        body: t(locale, "ask_page.machine_offline_body", { v: unsent.text }),
      };
    case "read_failed":
      return {
        title: t(locale, "conversation.delivery_failed"),
        body: t(locale, "ask_page.unavailable_body", { v: unsent.text }),
      };
    case "send_failed":
      return {
        title: t(locale, "conversation.delivery_failed"),
        body: t(locale, "ask_page.send_failed_body", { v: unsent.text }),
      };
  }
}
