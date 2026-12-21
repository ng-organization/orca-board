import {
  AgentIdSchema,
  AlertSeveritySchema,
  QuestionIdSchema,
} from "@orca-board/contract";
import { useEffect, useRef } from "react";
import { z } from "zod";
import type { LocationHistoryLike } from "../pairing/shell/auth.ts";
import {
  parseAlertNavigationUrl,
  type AlertNavigationTarget,
} from "./alert-navigation.ts";

const NavigateAlertMessageSchema = z.object({
  type: z.literal("orca:navigate-alert"),
  url: z.string().optional(),
  agentId: AgentIdSchema,
  focus: AlertSeveritySchema,
  questionId: QuestionIdSchema.nullable().optional(),
});

const ALERT_QUERY_KEYS = ["agent", "focus", "question"] as const;

function resolveNavigationOrigin(fallbackBaseUrl: string): string {
  if (typeof window !== "undefined" && window.location.origin.startsWith("http")) {
    return window.location.origin;
  }
  return fallbackBaseUrl;
}

export function readInitialAlertNavigationTarget(
  locationTarget: LocationHistoryLike | undefined,
  fallbackBaseUrl: string,
): AlertNavigationTarget | null {
  if (locationTarget === undefined) return null;
  const rawPath = `${locationTarget.location.pathname}${locationTarget.location.search}`;
  return parseAlertNavigationUrl(rawPath, resolveNavigationOrigin(fallbackBaseUrl));
}

function stripAlertQueryParams(locationTarget: LocationHistoryLike): void {
  const params = new URLSearchParams(locationTarget.location.search);
  let changed = false;
  for (const key of ALERT_QUERY_KEYS) {
    if (params.has(key)) {
      params.delete(key);
      changed = true;
    }
  }
  if (!changed) return;
  const nextSearch = params.toString();
  const nextUrl = `${locationTarget.location.pathname}${nextSearch.length > 0 ? `?${nextSearch}` : ""}${locationTarget.location.hash}`;
  locationTarget.history.replaceState(null, "", nextUrl);
}

interface MessageEventTargetLike {
  addEventListener(type: "message", listener: (event: Event) => void): void;
  removeEventListener(type: "message", listener: (event: Event) => void): void;
}

function isMessageEventTarget(value: unknown): value is MessageEventTargetLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "addEventListener") === "function" &&
    typeof Reflect.get(value, "removeEventListener") === "function"
  );
}

function resolveServiceWorkerMessageTarget(): MessageEventTargetLike | null {
  if (typeof navigator === "undefined") return null;
  const sw: unknown = Reflect.get(navigator, "serviceWorker");
  return isMessageEventTarget(sw) ? sw : null;
}

export function useAlertNavigationEffects(params: {
  readonly isAuthenticated: boolean;
  readonly hasSnapshot: boolean;
  readonly initialTarget: AlertNavigationTarget | null;
  readonly locationTarget: LocationHistoryLike | undefined;
  readonly onNavigateTarget: (target: AlertNavigationTarget) => void;
}): void {
  const consumedInitialRef = useRef<boolean>(false);
  const navigateRef = useRef(params.onNavigateTarget);

  useEffect(() => {
    navigateRef.current = params.onNavigateTarget;
  });

  const { isAuthenticated, hasSnapshot, initialTarget, locationTarget } = params;

  useEffect(() => {
    if (!isAuthenticated || !hasSnapshot || initialTarget === null || consumedInitialRef.current) {
      return;
    }
    consumedInitialRef.current = true;
    navigateRef.current(initialTarget);
    if (locationTarget !== undefined) {
      stripAlertQueryParams(locationTarget);
    }
  }, [hasSnapshot, initialTarget, isAuthenticated, locationTarget]);

  useEffect(() => {
    if (!isAuthenticated) return;
    const swTarget = resolveServiceWorkerMessageTarget();
    if (swTarget === null) return;
    const handleMessage = (event: Event): void => {
      const data: unknown = Reflect.get(event, "data");
      const parsed = NavigateAlertMessageSchema.safeParse(data);
      if (!parsed.success) return;
      navigateRef.current({
        agentId: parsed.data.agentId,
        focus: parsed.data.focus,
        questionId: parsed.data.questionId ?? null,
      });
    };
    swTarget.addEventListener("message", handleMessage);
    return () => {
      swTarget.removeEventListener("message", handleMessage);
    };
  }, [isAuthenticated]);
}
