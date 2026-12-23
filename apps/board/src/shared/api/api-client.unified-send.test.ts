import {
  ALL_ERROR_CODES,
  AUTHORIZATION_HEADER,
  AgentIdSchema,
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  ImageAttachmentIdSchema,
  parseJson,
  type SendAgentMessageInput,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as boardExports from "../../index.ts";
import {
  listFilesByExtension,
  readTextFile,
  readTextFileIfExists,
} from "../../testing/style-checks/board-files-test-fixture.ts";
import {
  classifyApiError,
  createBoardApiClient,
  getErrorMessageKey,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "./api-client.ts";

const BOARD_SRC_URL = new URL("../../", import.meta.url);
const OWNER_SEND_CLIENT_PATH = "conversation/composer/owner-send-client.ts";
const OWNER_SEND_IDENTIFIER = /ownerSendClient|owner-send-client/i;
const PASS_THROUGH_FILES = [
  "use-board-session.ts",
  "BoardMainView.tsx",
  "conversation/messages/ConversationView.tsx",
  "conversation/composer/MessageComposer.tsx",
  "conversation/composer/use-composer.ts",
] as const;

interface RecordedSend {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly contractVersion: string | null;
  readonly body: unknown;
}

const RecordedBodySchema = z.record(z.string(), z.unknown());

function unifiedSendBundle(
  recorded: RecordedSend[],
  respond: () => Response,
): BoardApiClientBundle {
  return createBoardApiClient({
    baseUrl: `${["http", "://"].join("")}127.0.0.1:47130/`,
    getToken: () => "tok-unified-owner",
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const raw = await req.text();
      recorded.push({
        method: req.method,
        path: decodeURIComponent(new URL(req.url).pathname),
        authorization: req.headers.get(AUTHORIZATION_HEADER),
        contractVersion: req.headers.get(CONTRACT_VERSION_HEADER),
        body: raw.length > 0 ? parseJson(raw, RecordedBodySchema) : null,
      });
      return respond();
    },
  });
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Reads `client.agents.sendMessage` at runtime so this file type-checks before the method is declared. */
function callUnifiedSendMessage(bundle: BoardApiClientBundle, input: SendAgentMessageInput): Promise<unknown> {
  const agents: object = bundle.client.agents;
  const sendMessage: unknown = Reflect.get(agents, "sendMessage");
  if (typeof sendMessage !== "function") {
    return Promise.reject(new Error("bundle.client.agents.sendMessage is not a function"));
  }
  return Promise.resolve(Reflect.apply(sendMessage, agents, [input]));
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected the request to be rejected");
}

describe("AC1 single OpenAPILink: agents.sendMessage is served by the unified api-client bundle", () => {
  it("AC1: bundle.client.agents.sendMessage sends POST /api/agents/{agentId}/messages with Authorization and x-orca-contract-version headers", async () => {
    const recorded: RecordedSend[] = [];
    const delivered = {
      messageId: "msg:0123456789abcdef",
      agentId: "m7:t3",
      deliveryState: "queued",
      sentAt: "2026-12-19T08:00:00.000Z",
      imageCount: 1,
    };
    const bundle = unifiedSendBundle(recorded, () => jsonResponse(200, delivered));

    const output = await callUnifiedSendMessage(bundle, {
      agentId: AgentIdSchema.parse("m7:t3"),
      expectedStatus: "working",
      text: "please continue",
      imageIds: [ImageAttachmentIdSchema.parse("img:1234567890abcdef")],
    });

    expect(output).toEqual(delivered);
    expect(recorded).toEqual([
      {
        method: "POST",
        path: "/api/agents/m7:t3/messages",
        authorization: "Bearer tok-unified-owner",
        contractVersion: CONTRACT_VERSION,
        body: {
          expectedStatus: "working",
          text: "please continue",
          imageIds: ["img:1234567890abcdef"],
        },
      },
    ]);
  });
});

describe("AC1 single OpenAPILink: the separate owner-send-client and its pass-through are gone", () => {
  it("AC1: owner-send-client.ts is deleted and the board entry no longer exports createOwnerSendClient / OwnerSendClient", () => {
    const entrySource = readTextFile(new URL("index.ts", BOARD_SRC_URL));
    expect({
      ownerSendClientFileExists: readTextFileIfExists(new URL(OWNER_SEND_CLIENT_PATH, BOARD_SRC_URL)) !== undefined,
      runtimeExportsCreateOwnerSendClient: Object.keys(boardExports).includes("createOwnerSendClient"),
      entryMentionsOwnerSendClient: /\b(?:create)?OwnerSendClient\b|owner-send-client/.test(entrySource),
    }).toEqual({
      ownerSendClientFileExists: false,
      runtimeExportsCreateOwnerSendClient: false,
      entryMentionsOwnerSendClient: false,
    });
  });

  it("AC1: the whole board production source constructs exactly one OpenAPILink, inside shared/api/api-client.ts", () => {
    const productionFiles = [
      ...listFilesByExtension(BOARD_SRC_URL, ".ts"),
      ...listFilesByExtension(BOARD_SRC_URL, ".tsx"),
    ].filter((file) => !/\.test\.tsx?$|-test-fixture\.tsx?$|^testing\//.test(file.relativePath));
    const linkSites = productionFiles.flatMap((file) => {
      const count = readTextFile(file.url).match(/new\s+OpenAPILink\b/g)?.length ?? 0;
      return Array.from({ length: count }, () => file.relativePath);
    });
    expect(linkSites).toEqual(["shared/api/api-client.ts"]);
  });

  it("AC1: use-board-session, BoardMainView, ConversationView, MessageComposer and use-composer no longer create or pass through ownerSendClient", () => {
    const offenders = PASS_THROUGH_FILES.filter((relativePath) => {
      const source = readTextFileIfExists(new URL(relativePath, BOARD_SRC_URL)) ?? "";
      return OWNER_SEND_IDENTIFIER.test(source);
    });
    expect(offenders).toEqual([]);
  });
});

const EXPECTED_MESSAGE_KEYS: Readonly<Record<BoardApiErrorCode, string>> = {
  UNAUTHORIZED: "errors.message.unauthorized",
  FORBIDDEN: "errors.message.forbidden",
  CONTRACT_VERSION_MISMATCH: "errors.message.contract_version_mismatch",
  INVALID_INPUT: "errors.message.invalid_input",
  AGENT_NOT_FOUND: "errors.message.agent_not_found",
  INVALID_ONE_TIME_CODE: "errors.message.invalid_one_time_code",
  BACKEND_UNAVAILABLE: "errors.message.backend_unavailable",
  INTERNAL_ERROR: "errors.message.internal_error",
  DEVICE_NOT_FOUND: "errors.message.device_not_found",
  RATE_LIMITED: "errors.message.rate_limited",
  PUSH_SUBSCRIPTION_NOT_FOUND: "board.push_subscription_not_found",
  TERMINAL_NOT_FOUND: "errors.message.agent_not_found",
  CONVERSATION_SESSION_NOT_FOUND: "errors.message.agent_not_found",
  CONVERSATION_OUTPUT_NOT_FOUND: "errors.message.agent_not_found",
  CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE: "errors.message.backend_unavailable",
  INVALID_CURSOR: "errors.message.invalid_input",
  AGENT_STATUS_NOT_SENDABLE: "errors.message.forbidden",
  AGENT_NOT_RUNNING: "errors.message.forbidden",
  TERMINAL_NOT_READY: "errors.message.backend_unavailable",
  IMAGE_ATTACHMENT_NOT_FOUND: "errors.message.agent_not_found",
  IMAGE_TOO_LARGE: "errors.message.invalid_input",
  UNSUPPORTED_IMAGE_TYPE: "errors.message.invalid_input",
  MACHINE_UNREACHABLE: "errors.message.backend_unavailable",
  MACHINE_BUSY_TIMEOUT: "errors.message.backend_unavailable",
  QUESTION_NOT_FOUND: "errors.message.agent_not_found",
  QUESTION_ALREADY_RESOLVED: "errors.message.forbidden",
  QUESTION_CHANGED: "errors.message.forbidden",
  QUESTION_NOT_ANSWERABLE_ON_BOARD: "errors.message.forbidden",
  BOARD_DEVICE_CREDENTIAL_REQUIRED: "errors.message.forbidden",
  INVALID_QUESTION_ANSWER: "errors.message.invalid_input",
  OBSERVED_SCREEN_MISMATCH: "errors.message.forbidden",
  OBSERVED_FREE_TEXT_NOT_ALLOWED: "errors.message.invalid_input",
  LAUNCH_PROVIDER_UNSUPPORTED: "errors.message.invalid_input",
  MACHINE_NOT_FOUND: "errors.message.agent_not_found",
  AGENT_LAUNCH_FAILED: "errors.message.backend_unavailable",
  SLASH_COMMANDS_UNAVAILABLE: "errors.message.backend_unavailable",
  AGENT_FILES_UNAVAILABLE: "errors.message.backend_unavailable",
  GITHUB_UNAVAILABLE: "errors.message.backend_unavailable",
  ISSUE_NOT_FOUND: "board.issues_not_found",
  NETWORK_ERROR: "errors.message.backend_unavailable",
  UNKNOWN_ERROR: "errors.message.internal_error",
};

describe("AC2 error classification reuses AllErrorCodeSchema with unchanged results", () => {
  it("AC2: classifyApiError returns every AllErrorCodeSchema code as-is regardless of HTTP status", () => {
    const named = [
      "AGENT_STATUS_NOT_SENDABLE", "TERMINAL_NOT_READY", "CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE",
      "MACHINE_BUSY_TIMEOUT", "DEVICE_NOT_FOUND", "RATE_LIMITED",
      "SLASH_COMMANDS_UNAVAILABLE", "AGENT_FILES_UNAVAILABLE", "GITHUB_UNAVAILABLE", "ISSUE_NOT_FOUND",
    ] as const;
    for (const code of named) expect(ALL_ERROR_CODES).toContain(code);
    const mismatched = ALL_ERROR_CODES.filter(
      (code) => classifyApiError(new ORPCError(code, { status: 418 })) !== code
        || classifyApiError(new ORPCError(code, { status: 401 })) !== code,
    );
    expect(mismatched).toEqual([]);
  });

  it("AC2: classifyApiError keeps the HTTP status fallbacks 401/413/415/426/429/503 and the network/unknown fallbacks", () => {
    const byStatus = [401, 413, 415, 426, 429, 503, 500, 404, 409].map((status) =>
      classifyApiError(new ORPCError("NOT_A_REGISTERED_CODE", { status })),
    );
    expect(byStatus).toEqual([
      "UNAUTHORIZED", "IMAGE_TOO_LARGE", "UNSUPPORTED_IMAGE_TYPE", "CONTRACT_VERSION_MISMATCH",
      "RATE_LIMITED", "BACKEND_UNAVAILABLE", "INTERNAL_ERROR", "INTERNAL_ERROR", "INTERNAL_ERROR",
    ]);
    expect(classifyApiError(new TypeError("Failed to fetch"))).toBe("NETWORK_ERROR");
    expect(classifyApiError({ name: "NetworkError", message: "offline" })).toBe("NETWORK_ERROR");
    expect(classifyApiError(new Error("boom"))).toBe("UNKNOWN_ERROR");
    expect(classifyApiError("plain string")).toBe("UNKNOWN_ERROR");
  });

  it("AC2: getErrorMessageKey maps every board error code exactly as before the refactor", () => {
    const boardCodes: readonly BoardApiErrorCode[] = [...ALL_ERROR_CODES, "NETWORK_ERROR", "UNKNOWN_ERROR"];
    expect(Object.keys(EXPECTED_MESSAGE_KEYS).sort()).toEqual([...boardCodes].sort());
    const actual = Object.fromEntries(boardCodes.map((code) => [code, getErrorMessageKey(code)]));
    expect(actual).toEqual(EXPECTED_MESSAGE_KEYS);
  });

  it("AC2: api-client.ts no longer hand-writes segment z.enum schemas or per-segment safeParse, and uses AllErrorCodeSchema", () => {
    const source = readTextFile(new URL("shared/api/api-client.ts", BOARD_SRC_URL));
    const segmentEnums = source.match(/z\.enum\(\s*[A-Z0-9_]*ERROR_CODES\s*\)/g) ?? [];
    const errorCodeSafeParses = source.match(/\b\w*ErrorCodeSchema\.safeParse\(/g) ?? [];
    expect({
      usesAllErrorCodeSchema: /\bAllErrorCodeSchema\b/.test(source),
      segmentEnums,
      atMostOneErrorCodeSafeParse: errorCodeSafeParses.length <= 1,
    }).toEqual({ usesAllErrorCodeSchema: true, segmentEnums: [], atMostOneErrorCodeSafeParse: true });
  });
});

describe("AC3 no regression in owner message sending through the unified client", () => {
  it("AC3: unified sendMessage surfaces 409 AGENT_STATUS_NOT_SENDABLE and 503 TERMINAL_NOT_READY as classified ORPC errors", async () => {
    const replies = [
      jsonResponse(409, {
        defined: true, code: "AGENT_STATUS_NOT_SENDABLE", status: 409, message: "not sendable",
        data: { retryable: false, aiHint: "request_owner_action" },
      }),
      jsonResponse(503, {
        defined: true, code: "TERMINAL_NOT_READY", status: 503, message: "settling",
        data: { retryable: true, aiHint: "retry_with_backoff" },
      }),
    ];
    const recorded: RecordedSend[] = [];
    const bundle = unifiedSendBundle(recorded, () => replies.shift() ?? jsonResponse(500, {}));
    const input: SendAgentMessageInput = {
      agentId: AgentIdSchema.parse("m7:t3"),
      expectedStatus: "idle",
      text: "hello again",
    };

    const first = await captureRejection(callUnifiedSendMessage(bundle, input));
    const second = await captureRejection(callUnifiedSendMessage(bundle, input));

    expect(first).toBeInstanceOf(ORPCError);
    expect(classifyApiError(first)).toBe("AGENT_STATUS_NOT_SENDABLE");
    expect(classifyApiError(second)).toBe("TERMINAL_NOT_READY");
    expect(recorded.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      "POST /api/agents/m7:t3/messages",
      "POST /api/agents/m7:t3/messages",
    ]);
  });
});
