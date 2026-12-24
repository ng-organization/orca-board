import { BearerTokenSchema, contract } from "@orca-board/contract";
import { enMessages } from "@orca-board/i18n";
import { expect, it } from "vitest";
import { callContractProcedure } from "./client.ts";
import { createI18nCliTranslator } from "./messages.ts";

const REFUSAL = "It is unclear which device is meant. Rename that device on the controller.";

/** 后台拿 `message` 回这个错误时，命令行打给人看的那句。 */
async function printed(procedure: string, code: string, status: number, message: string): Promise<string> {
  const body = { defined: true, code, status, message, data: { params: {}, retryable: false, aiHint: "fix_input" } };
  const res = await callContractProcedure({
    router: contract, apiBaseUrl: "http://127.0.0.1:1/api/v1", token: BearerTokenSchema.parse("t".repeat(43)),
    translator: createI18nCliTranslator("en"),
    fetchImpl: () => Promise.resolve(Response.json(body, { status })),
  }, procedure.split("."), {
    groupId: "wg-1-abcdef", role: "worker", name: "w1", machine: "m2", scope: "resource:m2:app", holder: "m1:t1",
  });
  return res.ok ? "ok" : res.failure.envelope.error.message;
}

const PROCEDURES = ["workGroups.spawn", "workGroups.checkDevice", "slots.release"];

it.each(PROCEDURES)("%s：拒绝说明原样显示", async (procedure) => {
  expect(await printed(procedure, "INVALID_INPUT", 400, REFUSAL)).toBe(REFUSAL);
});

it.each([...PROCEDURES, "agents.launch"])("%s：后台出故障时带的原文照旧不打", async (procedure) => {
  const raw = "ENOENT: no such file, open '/srv/private/notes'";
  expect(await printed(procedure, "BACKEND_UNAVAILABLE", 503, raw)).toBe(enMessages["errors.message.backend_unavailable"]);
});
