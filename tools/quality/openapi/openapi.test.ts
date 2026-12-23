import {
  CONTRACT_VERSION,
  baseContract,
  baseProcedure,
  contract,
  listContractProcedures,
  parseJson,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  OPENAPI_EXPECTED_VERSION,
  OPENAPI_RELATIVE_PATH,
  checkOpenApi,
  formatViolationReport,
  generateOpenApiDocument,
  renderOpenApiJson,
} from "../check-openapi.ts";

const SEGMENT_1_2_BASE_PATHS = [
  "/agents",
  "/agents/{agentId}/read",
  "/devices",
  "/devices/{deviceId}",
  "/events",
  "/pairing",
  "/pairing/exchange",
] as const;

describe("OpenAPI generation from contract", () => {
  it("generates OpenAPI 3.1.1 with all Segment 1+2 base paths, security schemes, and version", async () => {
    const raw = await renderOpenApiJson(contract, true);
    const doc = parseJson(raw, z.record(z.string(), z.unknown()));
    expect(doc["openapi"]).toBe(OPENAPI_EXPECTED_VERSION);

    const info = z
      .object({ title: z.string(), version: z.string() })
      .parse(doc["info"]);
    expect(info.version).toBe(CONTRACT_VERSION);

    const paths = z
      .record(z.string(), z.record(z.string(), z.unknown()))
      .parse(doc["paths"]);
    expect(Object.keys(paths)).toEqual(
      expect.arrayContaining([...SEGMENT_1_2_BASE_PATHS]),
    );
  });

  it("sets bearerAuth, x-orca-access, and x-orca-cli on every operation", async () => {
    const doc = await generateOpenApiDocument(contract, true);
    const paths = z
      .record(
        z.string(),
        z.record(
          z.string(),
          z.object({
            security: z.array(z.record(z.string(), z.array(z.string()))),
            "x-orca-access": z.unknown(),
            "x-orca-cli": z.object({ exposeToAiCli: z.boolean() }),
          }),
        ),
      )
      .parse(doc["paths"]);

    expect(paths["/agents"]?.["get"]?.security).toEqual([{ bearerAuth: [] }]);
    expect(paths["/agents"]?.["get"]?.["x-orca-cli"]).toEqual({
      exposeToAiCli: true,
    });
    expect(paths["/pairing"]?.["post"]?.security).toEqual([
      { bearerAuth: [] },
    ]);
    expect(paths["/pairing"]?.["post"]?.["x-orca-cli"]).toEqual({
      exposeToAiCli: false,
    });
    expect(paths["/pairing/exchange"]?.["post"]?.security).toEqual([]);
    expect(paths["/devices"]?.["get"]?.security).toEqual([
      { bearerAuth: [] },
    ]);
    expect(paths["/devices/{deviceId}"]?.["delete"]?.security).toEqual([
      { bearerAuth: [] },
    ]);
    expect(paths["/events"]?.["get"]?.["x-orca-cli"]).toEqual({
      exposeToAiCli: false,
    });
  });
});

describe("checkOpenApi unit enforcement", () => {
  it("blocks missing, drifted, untracked, and invalid-metadata specs", async () => {
    const missing = await checkOpenApi({
      readSpecText: () => Promise.resolve(null),
    });
    expect(missing.ok).toBe(false);
    expect(missing.violations[0]?.path).toBe(OPENAPI_RELATIVE_PATH);

    const expected = await renderOpenApiJson(baseContract, true);
    const tampered = expected.replace("orca-board API", "hand-edited title");
    const drifted = await checkOpenApi({
      readSpecText: () => Promise.resolve(tampered),
    });
    expect(drifted.ok).toBe(false);
    expect(formatViolationReport(drifted.violations)).toContain("不一致");

    const untracked = await checkOpenApi({
      isSpecTracked: () => Promise.resolve(false),
      readSpecText: () => Promise.resolve(expected),
    });
    expect(untracked.ok).toBe(false);
    expect(untracked.violations[0]?.message).toContain("git add");

    const brokenRouter = {
      leaky: baseProcedure
        .route({ method: "GET", path: "/leaky" })
        .output(z.strictObject({ ok: z.boolean() })),
    };
    const invalidMeta = await checkOpenApi({
      router: brokenRouter,
      useCommonSchemas: false,
      readSpecText: () => Promise.resolve("{}"),
    });
    expect(invalidMeta.ok).toBe(false);
  });

  it("passes when the spec is tracked and matches the generated output", async () => {
    const expected = await renderOpenApiJson(baseContract, true);
    const ok = await checkOpenApi({
      isSpecTracked: () => Promise.resolve(true),
      readSpecText: () => Promise.resolve(expected),
    });
    expect(ok.ok).toBe(true);
    expect(ok.procedureCount).toBe(listContractProcedures(contract).length);
    expect(ok.procedureCount).toBeGreaterThanOrEqual(
      SEGMENT_1_2_BASE_PATHS.length,
    );
    expect(ok.contractVersion).toBe(CONTRACT_VERSION);
  });
});
