import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { AGY, accountRuntime, bound } from "../testing/work-group-account-test-fixture.ts";
import { buildCandidateVerifier } from "./work-group-spawn-account.ts";

const MODEL = "gemini-4-neon-high";

it.each([
  {
    name: "程序没装就算设备不行，不再经换号工具核对", bare: { code: 127, stdout: "" },
    verdict: { ok: false, scope: "device", reason: "command_not_installed" }, ran: ["agy"],
  },
  { name: "默认登录号没有这个模型不拦，照样核对这个号", bare: { code: 0, stdout: "other-model\n" }, verdict: { ok: true }, ran: ["agy", "agy-swap"] },
])("逐号核对前先不带账号试一次程序：$name", async ({ bare, verdict, ran }) => {
  const calls: (string | undefined)[] = [];
  const runtime = accountRuntime({
    herdrClient: {
      listTerminals: () => Promise.reject(new Error("unused")),
      execOnMachine: ({ argv }) => {
        calls.push(argv[0]);
        return Promise.resolve(fakeHcExecResult(argv[0] === "agy" ? bare : { stdout: `${MODEL}\n` }));
      },
    },
  });
  const binding = bound("agy-pool", "1", "agy_swap");
  const verify = buildCandidateVerifier({ runtime, program: AGY, model: MODEL, machine: "m1", machineId: "m1", localCoreId: null, bindings: [binding] });
  expect(await verify?.({ accountAlias: "agy-pool", binding })).toEqual(verdict);
  expect(calls).toEqual(ran);
});
