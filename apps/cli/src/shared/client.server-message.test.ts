import { BearerTokenSchema, contract } from "@orca-board/contract";
import { enMessages } from "@orca-board/i18n";
import { expect, it } from "vitest";
import { callContractProcedure } from "./client.ts";
import { createI18nCliTranslator } from "./messages.ts";

const RAW = "ENOENT: no such file, open '/srv/private/notes'";
const GENERIC = enMessages["errors.message.backend_unavailable"];
const START = { projectId: "other", issueNumber: 1 };
const SIDE = { role: "researcher", purpose: "Compare", prompt: "Compare the two." };

/** 后台拿 `message` 报连不上时，命令行打给人看的那句。 */
async function printed(procedure: string, input: unknown, message: string): Promise<string> {
  const body = { defined: true, code: "BACKEND_UNAVAILABLE", status: 503, message, data: { params: {}, retryable: true, aiHint: "retry_with_backoff" } };
  const res = await callContractProcedure({
    router: contract, apiBaseUrl: "http://127.0.0.1:1/api/v1", token: BearerTokenSchema.parse("t".repeat(43)),
    translator: createI18nCliTranslator("en"),
    fetchImpl: () => Promise.resolve(Response.json(body, { status: 503 })),
  }, procedure.split("."), input);
  return res.ok ? "ok" : res.failure.envelope.error.message;
}

it.each([["workGroups.start", START], ["workGroups.dispatch", { projectId: "other", event: "go" }], ["side.start", SIDE]])("%s：后台写的原因照打；只有错误码时仍打平常那句", async (procedure, input) => {
  const cause = "The launch failed: could not start the terminal (timeout).";
  expect(await printed(procedure, input, cause)).toBe(cause);
  expect(await printed(procedure, input, "BACKEND_UNAVAILABLE")).toBe(GENERIC);
});

it.each([
  ["workGroups.list", {}], ["workGroups.get", { groupId: "wg-1-abcdef" }], ["agents.list", {}],
  ["workGroups.start", { ...START, leadTerminalId: "t1" }],
])("%s %j：后台带了异常原文也照旧打平常那句", async (procedure, input) => {
  expect(await printed(procedure, input, RAW)).toBe(GENERIC);
});
