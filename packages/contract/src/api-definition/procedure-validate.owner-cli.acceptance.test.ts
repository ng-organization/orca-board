import { expect, it } from "vitest";
import { z } from "zod";
import { defineProcedure, type ProcedureAccess } from "./procedure.ts";
import { validateContractMetadata } from "./procedure-validate.ts";

function routerWith(access: ProcedureAccess, cli: { exposeToAiCli: boolean; exposeToOwnerCli?: boolean }) {
  return {
    fixture: {
      action: defineProcedure({
        method: "POST",
        path: "/fixture/action",
        summary: "Fixture action",
        description: "Fixture procedure for cli exposure validation",
        tags: ["fixture"],
        access,
        cli,
      }).output(z.strictObject({ ok: z.boolean() })),
    },
  } as const;
}

const OWNER_ONLY: ProcedureAccess = { auth: "bearer", allowedIdentities: ["owner"] };
const OWNER_AND_ROLE: ProcedureAccess = { auth: "bearer", allowedIdentities: ["owner", "role"] };

it("#258 C② 契约校验：放行交办人专用组合；仍拒绝交办人专用接口开 AI 命令、拒绝允许角色调的接口开交办人命令", () => {
  expect(validateContractMetadata(routerWith(OWNER_ONLY, { exposeToAiCli: false, exposeToOwnerCli: true }))).toEqual([]);

  const aiOnOwnerOnly = validateContractMetadata(routerWith(OWNER_ONLY, { exposeToAiCli: true }));
  expect(aiOnOwnerOnly.map((v) => v.procedure)).toEqual(["fixture.action"]);
  expect(aiOnOwnerOnly[0]?.message).toContain("exposeToAiCli");

  const ownerCliOnRoleCallable = validateContractMetadata(
    routerWith(OWNER_AND_ROLE, { exposeToAiCli: true, exposeToOwnerCli: true }),
  );
  expect(ownerCliOnRoleCallable.map((v) => v.procedure)).toEqual(["fixture.action"]);
  expect(ownerCliOnRoleCallable[0]?.message).toContain("exposeToOwnerCli");

  const ownerCliOnRoleCallableNoAiFlag = validateContractMetadata(
    routerWith(OWNER_AND_ROLE, { exposeToAiCli: false, exposeToOwnerCli: true }),
  );
  expect(ownerCliOnRoleCallableNoAiFlag.map((v) => v.procedure)).toEqual(["fixture.action"]);
  expect(ownerCliOnRoleCallableNoAiFlag[0]?.message).toContain("exposeToOwnerCli");
});
