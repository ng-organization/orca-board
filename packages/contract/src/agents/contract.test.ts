import { oc } from "@orpc/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BoardSettingsOutputSchema,
  CONTRACT_VERSION,
  ERROR_CODES,
  PAIRING_EXCHANGE_RATE_LIMIT,
  ProcedureAccessSchema,
  ProcedureCliSchema,
  RATE_LIMITED_ERROR,
  UNAUTHENTICATED_SURFACE_POLICY,
  baseProcedure,
  boardSettingsContract,
  contract,
  defineProcedure,
  listContractProcedures,
  validateContractMetadata,
  type AnyContractRouter,
} from "../index.ts";

const INVALID_CONTRACT_CASES: readonly {
  readonly router: AnyContractRouter;
  readonly expected: string;
}[] = [
  {
    router: {
      broken: oc
        .route({ method: "GET", path: "/broken" })
        .output(z.strictObject({})),
    },
    expected: "missing valid access metadata",
  },
  {
    router: {
      badCli: defineProcedure({
        method: "POST",
        path: "/bad-cli",
        summary: "Bad",
        description: "Owner only exposed to AI CLI",
        tags: ["pairing"],
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: true },
      }).output(z.strictObject({})),
    },
    expected: "cli.exposeToAiCli=true",
  },
  {
    router: {
      badErr: defineProcedure({
        method: "GET",
        path: "/bad-err",
        summary: "Bad err",
        description: "Unregistered error",
        tags: ["agents"],
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: false },
      })
        .errors({ CUSTOM_UNREGISTERED: { status: 400, data: z.strictObject({}) } })
        .output(z.strictObject({})),
    },
    expected: "unregistered error code",
  },
  {
    router: {
      badErrShape: baseProcedure
        .meta({
          access: { auth: "bearer", allowedIdentities: ["owner"] },
          cli: { exposeToAiCli: false },
        })
        .route({ method: "GET", path: "/bad-shape" })
        .errors({
          AGENT_NOT_FOUND: {
            status: 404,
            data: z.strictObject({ params: z.strictObject({}) }),
          },
        })
        .output(z.strictObject({})),
    },
    expected: "4-field data schema",
  },
  {
    router: {
      missingRateLimitErr: defineProcedure({
        method: "POST",
        path: "/bad-rate-limit",
        summary: "Bad rate limit",
        description: "Declares rateLimit without RATE_LIMITED error",
        tags: ["pairing"],
        access: { auth: "one_time_code" },
        cli: { exposeToAiCli: false },
        rateLimit: PAIRING_EXCHANGE_RATE_LIMIT,
      }).output(z.strictObject({})),
    },
    expected: "RATE_LIMITED error",
  },
  {
    router: {
      invalidRateLimitMeta: baseProcedure
        .meta({
          access: { auth: "one_time_code" },
          cli: { exposeToAiCli: false },
          rateLimit: {
            scope: "global",
            maxRequests: 0,
            windowSeconds: 1,
            invalidateOnFailure: false,
          },
        })
        .route({ method: "POST", path: "/bad-rate-limit-meta" })
        .output(z.strictObject({})),
    },
    expected: "invalid rateLimit metadata",
  },
  {
    router: {
      unthrottledExchange: defineProcedure({
        method: "POST",
        path: "/unthrottled-exchange",
        summary: "Unthrottled exchange",
        description: "Missing rateLimit on one_time_code endpoint",
        tags: ["pairing"],
        access: { auth: "one_time_code" },
        cli: { exposeToAiCli: false },
      }).output(z.strictObject({})),
    },
    expected: "one_time_code",
  },
  {
    router: {
      exchangeOne: defineProcedure({
        method: "POST",
        path: "/exchange-one",
        summary: "Exchange one",
        description: "First exchange endpoint",
        tags: ["pairing"],
        access: { auth: "one_time_code" },
        cli: { exposeToAiCli: false },
        rateLimit: PAIRING_EXCHANGE_RATE_LIMIT,
      })
        .errors(RATE_LIMITED_ERROR)
        .output(z.strictObject({})),
      exchangeTwo: defineProcedure({
        method: "POST",
        path: "/exchange-two",
        summary: "Exchange two",
        description: "Second unauthenticated exchange endpoint",
        tags: ["pairing"],
        access: { auth: "one_time_code" },
        cli: { exposeToAiCli: false },
        rateLimit: PAIRING_EXCHANGE_RATE_LIMIT,
      })
        .errors(RATE_LIMITED_ERROR)
        .output(z.strictObject({})),
    },
    expected: "at most one",
  },
];

describe("merged primary contract structure and metadata validation", () => {
  it("merges pairing.* and devices.* into contract with pairing.exchange as the sole unauthenticated procedure", () => {
    const entries = listContractProcedures(contract);
    expect(entries.map((e) => e.keyPath)).toEqual([
      "agents.list",
      "agents.markRead",
      "devices.list",
      "devices.revoke",
      "events.subscribe",
      "pairing.create",
      "pairing.exchange",
      "slots.acquire",
      "slots.list",
      "slots.release",
      "workGroups.disband",
      "workGroups.get",
      "workGroups.list",
      "workGroups.report",
      "workGroups.start",
      "workGroups.wait",
    ]);
    expect(CONTRACT_VERSION).toMatch(/^v1-[0-9a-f]{16}$/u);
    expect(validateContractMetadata(contract)).toEqual([]);
    expect(contract.agents.list["~orpc"].meta.cli).toEqual({ exposeToAiCli: true });
    expect(contract.agents.markRead["~orpc"].meta.cli).toEqual({ exposeToAiCli: false });
    expect(contract.events.subscribe["~orpc"].meta.cli).toEqual({ exposeToAiCli: false });
    expect(contract.pairing.create["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
    });
    expect(contract.pairing.exchange["~orpc"].meta).toEqual({
      access: { auth: "one_time_code" },
      cli: { exposeToAiCli: false },
      rateLimit: PAIRING_EXCHANGE_RATE_LIMIT,
    });
    expect(contract.devices.list["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
    });
    expect(contract.devices.revoke["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
    });
    const unauthenticatedPaths = entries
      .filter((entry) => {
        const meta = z.object({ access: ProcedureAccessSchema }).parse(entry.procedure["~orpc"].meta);
        return meta.access.auth !== "bearer";
      })
      .map((entry) => entry.keyPath);
    expect(unauthenticatedPaths).toEqual([...UNAUTHENTICATED_SURFACE_POLICY.exchangeProcedures]);
    expect(ERROR_CODES).toHaveLength(8);
  });

  it("blocks duplicate unauthenticated exchange endpoints, unthrottled one_time_code, and invalid metadata", () => {
    for (const entry of INVALID_CONTRACT_CASES) {
      const violations = validateContractMetadata(entry.router);
      expect(violations.some((v) => v.message.includes(entry.expected))).toBe(true);
    }
  });
});

describe("boardSettingsContract validation (#648)", () => {
  it("validates boardSettingsContract metadata and schema for GET /board/settings", () => {
    const entries = listContractProcedures(boardSettingsContract);
    expect(entries.map((e) => e.keyPath)).toEqual(["board.getSettings"]);
    expect(validateContractMetadata(boardSettingsContract)).toEqual([]);
    expect(boardSettingsContract.board.getSettings["~orpc"].meta).toEqual({
      access: { auth: "bearer", allowedIdentities: ["owner"] },
      cli: { exposeToAiCli: false },
    });
    expect(BoardSettingsOutputSchema.parse({ defaultLocale: "zh-CN" })).toEqual({ defaultLocale: "zh-CN" });
    expect(BoardSettingsOutputSchema.parse({ defaultLocale: "en" })).toEqual({ defaultLocale: "en" });
    expect(BoardSettingsOutputSchema.parse({ defaultLocale: null })).toEqual({ defaultLocale: null });
    expect(BoardSettingsOutputSchema.safeParse({ defaultLocale: "fr" }).success).toBe(false);
  });
});

describe("cli metadata exposeToOwnerCli validation", () => {
  it("defaults exposeToOwnerCli to false and rejects malformed cli objects", () => {
    expect(ProcedureCliSchema.parse({ exposeToAiCli: false })).toEqual({
      exposeToAiCli: false,
      exposeToOwnerCli: false,
    });
    expect(ProcedureCliSchema.safeParse({ exposeToAiCli: false, exposeToOwnerCli: "yes" }).success).toBe(false);
    expect(ProcedureCliSchema.safeParse({ exposeToAiCli: false, extra: true }).success).toBe(false);
  });

  it("rejects exposeToOwnerCli on one_time_code, standalone_agent, and owner-only with exposeToAiCli", () => {
    const oneTimeOwnerCli = {
      pairing: {
        exchange: defineProcedure({
          method: "POST",
          path: "/pairing/exchange",
          summary: "Exchange",
          description: "One-time code mistakenly exposed to owner CLI",
          tags: ["pairing"],
          access: { auth: "one_time_code" },
          cli: { exposeToAiCli: false, exposeToOwnerCli: true },
          rateLimit: PAIRING_EXCHANGE_RATE_LIMIT,
        })
          .errors(RATE_LIMITED_ERROR)
          .output(z.strictObject({})),
      },
    };
    const standaloneWithOwnerCli = {
      action: defineProcedure({
        method: "POST",
        path: "/standalone-owner-cli",
        summary: "Action",
        description: "Standalone agent procedure mistakenly exposed to owner CLI",
        tags: ["agents"],
        access: { auth: "bearer", allowedIdentities: ["owner", "standalone_agent"] },
        cli: { exposeToAiCli: false, exposeToOwnerCli: true },
      }).output(z.strictObject({})),
    };
    const ownerOnlyBothFlags = {
      action: defineProcedure({
        method: "POST",
        path: "/owner-both-flags",
        summary: "Action",
        description: "Owner-only procedure enabling both AI and owner CLI",
        tags: ["agents"],
        access: { auth: "bearer", allowedIdentities: ["owner"] },
        cli: { exposeToAiCli: true, exposeToOwnerCli: true },
      }).output(z.strictObject({})),
    };
    expect(
      validateContractMetadata(oneTimeOwnerCli).some((v) => v.message.includes("cli.exposeToOwnerCli=true")),
    ).toBe(true);
    expect(
      validateContractMetadata(standaloneWithOwnerCli).some((v) => v.message.includes("cli.exposeToOwnerCli=true")),
    ).toBe(true);
    expect(
      validateContractMetadata(ownerOnlyBothFlags).some((v) => v.message.includes("cli.exposeToAiCli=true")),
    ).toBe(true);
  });
});
