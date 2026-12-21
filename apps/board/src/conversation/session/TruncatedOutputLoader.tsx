import type {
  AgentId,
  ConversationCursor,
  ConversationSessionId,
  OutputRefId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMutation } from "@tanstack/react-query";
import { useState, type ReactElement } from "react";
import { formatBoardApiError } from "../../agents/state/labels.ts";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";
import { DetailedOrFallbackError } from "../../shared/errors/DetailedErrorAlert.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../../shared/shell/tailscale-hint-context.ts";

export interface BlockLoaderContext {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface TruncatedOutputLoaderProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agentId: AgentId;
  readonly sessionId: ConversationSessionId;
  readonly outputId: OutputRefId;
  readonly testId?: string;
  readonly quotable?: boolean;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface LoadedOutputState {
  readonly chunks: readonly string[];
  readonly hasMore: boolean;
  readonly nextCursor: ConversationCursor | null;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
}

function useTruncatedOutputLoader(props: TruncatedOutputLoaderProps) {
  const [state, setState] = useState<LoadedOutputState>({
    chunks: [],
    hasMore: true,
    nextCursor: null,
    errorCode: null,
    errorDetail: null,
  });
  const loadMutation = useMutation({
    mutationFn: (cursor: ConversationCursor | null) =>
      props.apiBundle.client.conversations.getOutput({
        agentId: props.agentId,
        outputId: props.outputId,
        sessionId: props.sessionId,
        ...(cursor !== null ? { cursor } : {}),
      }),
    onSuccess: (res) => {
      setState((prev) => ({
        chunks: [...prev.chunks, res.content],
        hasMore: res.hasMore,
        nextCursor: res.nextCursor,
        errorCode: null,
        errorDetail: null,
      }));
    },
    onError: (err: unknown) => {
      const code = classifyApiError(err);
      if (code === "UNAUTHORIZED") props.onUnauthorized();
      else if (code === "CONTRACT_VERSION_MISMATCH") props.onVersionMismatch();
      else setState((prev) => ({ ...prev, errorCode: code, errorDetail: extractInternalErrorDetail(err) }));
    },
  });
  return { state, loadMutation };
}

function TruncatedOutputLoader(props: TruncatedOutputLoaderProps): ReactElement {
  const { state, loadMutation } = useTruncatedOutputLoader(props);
  const loadedAny = state.chunks.length > 0;
  const buttonLabel = loadMutation.isPending
    ? t(props.locale, "conversation.loading_full_content")
    : loadedAny
      ? t(props.locale, "conversation.load_more_content")
      : t(props.locale, "conversation.load_full_content");

  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  return (
    <div data-testid={props.testId} className="mt-1 flex min-w-0 flex-col gap-1.5">
      {loadedAny ? (
        <pre
          data-testid="loaded-full-output"
          data-quote-content={props.quotable === true ? "true" : undefined}
          className="m-0 max-h-(--size-code-pre-max-height) overflow-auto rounded-md bg-terminal-bg px-3 py-2 font-mono text-caption leading-body whitespace-pre-wrap break-words text-terminal-fg"
        >
          {t(props.locale, "conversation.raw_text", { text: state.chunks.join("") })}
        </pre>
      ) : null}
      {state.errorCode !== null ? (
        <DetailedOrFallbackError
          locale={props.locale}
          detail={state.errorCode === "INTERNAL_ERROR" ? state.errorDetail : null}
          variant="inline"
          fallback={(
            <p role="alert" className="m-0 text-caption text-danger-fg">
              {formatBoardApiError(props.locale, state.errorCode, { suppressTailscaleHint })}
            </p>
          )}
        />
      ) : null}
      {state.hasMore ? (
        <button
          type="button"
          data-testid="load-full-output-button"
          disabled={loadMutation.isPending}
          onClick={() => { loadMutation.mutate(state.nextCursor); }}
          className="self-start cursor-pointer appearance-none border-0 bg-transparent px-1 py-0.5 font-sans text-caption font-semibold text-accent hover:underline disabled:cursor-not-allowed disabled:opacity-50"
        >
          {buttonLabel}
        </button>
      ) : null}
    </div>
  );
}

export function OptionalTruncatedLoader(props: {
  readonly ctx: BlockLoaderContext;
  readonly sessionId: ConversationSessionId;
  readonly truncated: boolean;
  readonly outputId: OutputRefId | null;
  readonly testId?: string;
  readonly quotable?: boolean;
}): ReactElement | null {
  if (!props.truncated || props.outputId === null) return null;
  return (
    <TruncatedOutputLoader
      locale={props.ctx.locale}
      apiBundle={props.ctx.apiBundle}
      agentId={props.ctx.agentId}
      sessionId={props.sessionId}
      outputId={props.outputId}
      {...(props.testId !== undefined ? { testId: props.testId } : {})}
      {...(props.quotable !== undefined ? { quotable: props.quotable } : {})}
      onUnauthorized={props.ctx.onUnauthorized}
      onVersionMismatch={props.ctx.onVersionMismatch}
    />
  );
}
