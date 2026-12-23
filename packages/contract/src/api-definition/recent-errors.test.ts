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

it("#1648 一条记录可以带原因码、AI 名字和总数；不带的老记录照旧", () => {
  const entry = {
    errorId: "E-0A9Z2K",
    step: "workGroups.refreshRoleCli",
    summary: "lead (m1:t1) still has the old orca command",
    retryable: false,
    count: 1,
    firstSeenAt: "2026-12-20T10:00:00.000Z",
    lastSeenAt: "2026-12-20T10:00:00.000Z",
  };
  const parse = (item: unknown) => ListRecentErrorsOutputSchema.safeParse({ items: [item] });
  const codes = [
    "role_cli_unreachable",
    "role_cli_records_unreadable",
    "role_cli_launch_files_missing",
    "role_cli_write_failed",
    "role_cli_disk_full",
  ];
  // names 可以只给前几个，count 是总数。
  const names = ["前端工人", "lead-t1", "审查", "w4", "w5", "w6"];
  for (const code of codes) {
    const withReason = { ...entry, reason: { code, names, count: 30 } };
    expect(parse(withReason).data?.items, code).toEqual([withReason]);
  }
  expect(parse(entry).success).toBe(true);
  expect(parse({ ...entry, reason: { code: "role directory gone", names, count: 6 } }).success).toBe(false);
  expect(parse({ ...entry, reason: { code: "role_cli_write_failed", names } }).success).toBe(false);
});
