import { BOARD_ROOT_ELEMENT_ID, mountBoardApp } from "./mount.tsx";

export {
  boardClientContract,
  classifyApiError,
  createBoardApiClient,
  extractAlreadyResolvedStatus,
  getErrorMessageKey,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type BoardClientContext,
  type BoardClientContract,
  type BoardContractClient,
  type BoardOrpcQueryUtils,
  type CreateBoardApiClientOptions,
} from "./shared/api/api-client.ts";
export {
  OWNER_TOKEN_STORAGE_KEY,
  consumeOneTimeCodeFromLocation,
  createBrowserCredentialStore,
  extractOneTimeCodeFromHash,
  stripHashFromBrowserUrl,
  type CredentialStore,
  type LocationHistoryLike,
  type StorageLike,
} from "./pairing/shell/auth.ts";
export {
  createBoardStore,
  type BoardConnectionState,
  type BoardEventApplyStatus,
  type BoardStore,
  type BoardStoreSnapshot,
} from "./agents/state/board-store.ts";
export { BoardApp, type BoardAppProps } from "./BoardApp.tsx";
export {
  createConversationStore,
  type ConversationEventApplyStatus,
  type ConversationStore,
  type ConversationStoreSnapshot,
  type ConversationViewMode,
  type TrackedOutboundMessage,
} from "./conversation/session/conversation-store.ts";
export {
  createOrpcConversationStreamAdapter,
  startConversationEventStream,
  type ConversationEventStreamOptions,
  type ConversationStreamAdapter,
} from "./conversation/session/conversation-stream.ts";
export { formatStatusDuration } from "./shared/store/duration.ts";
export {
  createOrpcEventStreamAdapter,
  startBoardEventStream,
  type BoardEventStreamOptions,
  type EventStreamAdapter,
} from "./agents/state/event-stream.ts";
export {
  computeLineDiff,
  type DiffLine,
  type LineDiffKind,
  type LineDiffResult,
} from "./conversation/messages/line-diff.ts";
export {
  LOCALE_STORAGE_KEY,
  detectInitialLocale,
  persistLocale,
  readStoredLocale,
  toggleLocale,
} from "./pairing/shell/locale.ts";
export {
  createOwnerSendClient,
  type OwnerSendClient,
} from "./conversation/composer/owner-send-client.ts";
export {
  createQuestionStore,
  type QuestionFeedbackNotice,
  type QuestionStore,
  type QuestionStoreSnapshot,
} from "./questions/question-store.ts";
export { BOARD_ROOT_ELEMENT_ID, mountBoardApp };

if (typeof document !== "undefined") {
  const rootElement = document.getElementById(BOARD_ROOT_ELEMENT_ID);
  if (rootElement !== null) {
    mountBoardApp(rootElement);
  }
}
