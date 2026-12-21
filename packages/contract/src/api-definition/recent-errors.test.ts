import { expect, it } from "vitest";
import {
  CONTRACT_COMMON_SCHEMAS,
  InternalErrorDataSchema,
  ListRecentErrorsOutputSchema,
  RecentErrorIdSchema,
  contract,
  validateContractMetadata,
} from "../index.ts";

it("validates InternalErrorDataSchema with optional errorId, step, summary inside params only", () => {
  expect(
    InternalErrorDataSchema.parse({
      params: {},
      retryable: false,
      aiHint: "report_internal_error",
    }),
  ).toEqual({
    params: {},
    retryable: false,
    aiHint: "report_internal_error",
  });

  expect(
    InternalErrorDataSchema.parse({
      params: {
        errorId: "E-7K9M2P",
        step: "conversations.get",
        summary: "process list command failed",
      },
      retryable: false,
      aiHint: "report_internal_error",
    }),
  ).toEqual({
    params: {
      errorId: "E-7K9M2P",
      step: "conversations.get",
      summary: "process list command failed",
    },
    retryable: false,
    aiHint: "report_internal_error",
  });

  expect(
    InternalErrorDataSchema.safeParse({
      params: {},
      retryable: false,
      aiHint: "report_internal_error",
      errorId: "E-7K9M2P",
    }).success,
  ).toBe(false);

  expect(RecentErrorIdSchema.safeParse("E-7K9M2P").success).toBe(true);
  expect(RecentErrorIdSchema.safeParse("E-ILOU01").success).toBe(false);
  expect(RecentErrorIdSchema.safeParse("E-12345").success).toBe(false);
});

it("declares board.listRecentErrors with owner bearer auth, scope, and common schemas", () => {
  expect(validateContractMetadata(contract)).toEqual([]);
  expect(contract.board.listRecentErrors["~orpc"].route).toMatchObject({
    method: "GET",
    path: "/board/recent-errors",
  });
  expect(contract.board.listRecentErrors["~orpc"].meta).toEqual({
    access: { auth: "bearer", allowedIdentities: ["owner"] },
    cli: { exposeToAiCli: false },
    scope: { owner: "all" },
  });
  expect("RecentErrorEntry" in CONTRACT_COMMON_SCHEMAS).toBe(true);
  expect("ListRecentErrorsOutput" in CONTRACT_COMMON_SCHEMAS).toBe(true);

  const parsed = ListRecentErrorsOutputSchema.parse({
    items: [
      {
        errorId: "E-0A9Z2K",
        step: "agents.sendMessage",
        summary: "terminal dispatch crashed",
        retryable: false,
        count: 3,
        firstSeenAt: "2026-12-20T10:00:00.000Z",
        lastSeenAt: "2026-12-20T10:01:00.000Z",
      },
    ],
  });
  expect(parsed.items).toHaveLength(1);
});
