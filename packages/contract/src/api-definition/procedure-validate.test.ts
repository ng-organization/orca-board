import type { AnyContractRouter } from "@orpc/contract";
import { expect, it } from "vitest";
import { z } from "zod";
import { PAIRING_EXCHANGE_RATE_LIMIT } from "../agents/devices.ts";
import * as contractPackage from "../index.ts";
import { RATE_LIMITED_ERROR } from "./errors.ts";
import { defineProcedure } from "./procedure.ts";
import { validateContractMetadata } from "./procedure-validate.ts";

function makeOneTimeCodeProcedure(options?: {
  readonly exposeToAiCli?: boolean;
  readonly exposeToOwnerCli?: boolean;
}) {
  return defineProcedure({
    method: "POST",
    path: "/one-time-exchange",
    summary: "Exchange one-time code",
    description: "Fixture one_time_code procedure for ADR 0014 metadata checks",
    tags: ["pairing"],
    access: { auth: "one_time_code" },
    cli: {
      exposeToAiCli: options?.exposeToAiCli ?? false,
      ...(options?.exposeToOwnerCli !== undefined
        ? { exposeToOwnerCli: options.exposeToOwnerCli }
        : {}),
    },
    rateLimit: PAIRING_EXCHANGE_RATE_LIMIT,
  })
    .errors(RATE_LIMITED_ERROR)
    .output(z.strictObject({ ok: z.boolean() }));
}

function isContractRouterObject(value: unknown): value is AnyContractRouter {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

it("validates every exported contract router in @orca-board/contract", () => {
  const exportedRouters = Object.entries(contractPackage)
    .filter(([name]) => name === "contract" || /^segment\d+Contract$/u.test(name))
    .map(([name, value]) => ({ name, value }));

  expect(exportedRouters.map((entry) => entry.name)).toEqual(
    expect.arrayContaining([
      "contract",
      "segment3Contract",
      "segment5Contract",
    ]),
  );

  const report = exportedRouters.map((entry) => ({
    name: entry.name,
    isRouter: isContractRouterObject(entry.value),
    violations: isContractRouterObject(entry.value)
      ? validateContractMetadata(entry.value)
      : [],
  }));
  expect(report).toEqual(
    exportedRouters.map((entry) => ({
      name: entry.name,
      isRouter: true,
      violations: [],
    })),
  );
});

it("allows only pairing.exchange as one_time_code procedure when alone and hidden from CLIs", () => {
  const pairingOnlyRouter: AnyContractRouter = {
    pairing: { exchange: makeOneTimeCodeProcedure() },
  };
  const retiredAuthRouter: AnyContractRouter = {
    auth: { exchangeCode: makeOneTimeCodeProcedure() },
  };
  expect(validateContractMetadata(pairingOnlyRouter)).toEqual([]);
  expect(validateContractMetadata(retiredAuthRouter)).toHaveLength(1);
});

it("rejects any new unregistered one_time_code procedure added to a contract router", () => {
  const unregisteredRouter: AnyContractRouter = {
    custom: {
      bypassLogin: makeOneTimeCodeProcedure(),
    },
  };
  const violations = validateContractMetadata(unregisteredRouter);
  expect(violations).toHaveLength(1);
  expect(violations[0]?.procedure).toBe("custom.bypassLogin");
  expect(violations[0]?.message).toContain('unregistered auth="one_time_code"');
});

it("rejects exposing pairing.exchange to AI CLI or owner CLI", () => {
  const cases: readonly { readonly router: AnyContractRouter; readonly expected: string }[] = [
    {
      router: { pairing: { exchange: makeOneTimeCodeProcedure({ exposeToAiCli: true }) } },
      expected: "cli.exposeToAiCli=true",
    },
    {
      router: { pairing: { exchange: makeOneTimeCodeProcedure({ exposeToOwnerCli: true }) } },
      expected: "cli.exposeToOwnerCli=true",
    },
  ];

  for (const item of cases) {
    expect(
      validateContractMetadata(item.router).some((v) => v.message.includes(item.expected)),
    ).toBe(true);
  }
});

it("rejects multiple one_time_code procedures in the same contract router", () => {
  const duplicateRouter: AnyContractRouter = {
    extra: { exchange: makeOneTimeCodeProcedure() },
    pairing: { exchange: makeOneTimeCodeProcedure() },
  };
  const violations = validateContractMetadata(duplicateRouter);
  expect(violations.some((v) => v.message.includes("at most one"))).toBe(true);
});
