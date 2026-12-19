import { BearerTokenSchema, contract } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createI18nCliTranslator } from "../shared/messages.ts";
import {
  executeDeviceCheckCommand,
  formatDeviceCheckHelp,
  parseDeviceCheckArgs,
} from "./device-check-command.ts";
import { formatDeviceHelp, parseDeviceCommandArgs } from "./device-command.ts";

const TOKEN = BearerTokenSchema.parse("owner_token_0123456789abcdef0123456789abcdef");

it("parses positional and --machine forms and rejects invalid check invocations", () => {
  expect(parseDeviceCommandArgs(["check", "m2"])).toEqual({
    ok: true,
    kind: "check",
    machine: "m2",
  });
  expect(parseDeviceCheckArgs(["--machine", "box-2", "--url", "http://127.0.0.1:49911"])).toEqual({
    ok: true,
    kind: "check",
    machine: "box-2",
    urlOverride: "http://127.0.0.1:49911",
  });
  for (const bad of [
    [],
    ["m2", "--machine", "m3"],
    ["m2", "m3"],
    ["bad machine!"],
    ["--machine", "-oops"],
    ["m2", "--unknown"],
  ]) {
    const res = parseDeviceCheckArgs(bad);
    expect(res.ok, bad.join(" ")).toBe(false);
    expect(!res.ok ? res.failure.envelope.error.code : "").toBe("INVALID_INPUT");
  }
});

it("formats bilingual device and device check help", () => {
  const zhDevice = formatDeviceHelp("v1-test", createI18nCliTranslator("zh-CN"));
  expect(zhDevice).toContain("（ls、revoke、check）");
  expect(zhDevice).toMatch(/^ {2}check\s+/mu);
  const enCheck = formatDeviceCheckHelp("v1-test", createI18nCliTranslator("en"));
  expect(enCheck).toContain("--machine");
  expect(enCheck).toContain("--url");
  expect(enCheck).toContain("--orca-home");
  expect(enCheck).not.toMatch(/\p{Script=Han}/u);
});

it("calls workGroups.checkDevice and returns validated output", async () => {
  const payload = {
    ok: true,
    machine: "m2",
    checks: [{ id: "hc_version", status: "pass", message: "ok" }],
  };
  let seen = "";
  const res = await executeDeviceCheckCommand({
    router: contract,
    apiBaseUrl: "http://127.0.0.1:49911/api",
    token: TOKEN,
    machine: "m2",
    fetchImpl: (req) => {
      seen = `${req.method} ${new URL(req.url).pathname}`;
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  });
  expect(seen).toBe("POST /api/work-groups/devices/m2/check");
  expect(res).toEqual({ ok: true, output: payload });
});
