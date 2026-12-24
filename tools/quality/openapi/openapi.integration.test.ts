import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  baseProcedure,
  contract,
  listContractProcedures,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  OPENAPI_RELATIVE_PATH,
  checkOpenApi,
  createDefaultSource,
  writeOpenApiSpec,
} from "../check-openapi.ts";

describe("checkOpenApi git repository integration", () => {
  it("verifies the real repo and refuses to generate from a broken router", async () => {
    const realRepoCheck = await checkOpenApi(createDefaultSource(process.cwd()));
    expect(realRepoCheck.ok).toBe(true);
    expect(realRepoCheck.procedureCount).toBe(
      listContractProcedures(contract).length,
    );
    expect(realRepoCheck.procedureCount).toBeGreaterThanOrEqual(7);

    const brokenRouter = {
      leaky: baseProcedure
        .route({ method: "GET", path: "/leaky" })
        .output(z.strictObject({ ok: z.boolean() })),
    };
    await expect(
      writeOpenApiSpec(tmpdir(), OPENAPI_RELATIVE_PATH, brokenRouter),
    ).rejects.toThrow(/拒绝生成 OpenAPI/u);
  });

  it("verifies git tracking, writeOpenApiSpec, and drift in a temporary git repo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orca-openapi-int-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      await writeOpenApiSpec(dir);

      const beforeAdd = await checkOpenApi(createDefaultSource(dir));
      expect(beforeAdd.ok).toBe(false);
      expect(beforeAdd.violations[0]?.message).toContain("尚未纳入 git 跟踪");

      execFileSync("git", ["add", OPENAPI_RELATIVE_PATH], { cwd: dir });
      const afterAdd = await checkOpenApi(createDefaultSource(dir));
      expect(afterAdd.ok).toBe(true);

      await writeFile(join(dir, OPENAPI_RELATIVE_PATH), "{}\n", "utf8");
      const afterTamper = await checkOpenApi(createDefaultSource(dir));
      expect(afterTamper.ok).toBe(false);
      expect(afterTamper.violations[0]?.message).toContain("不一致");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
