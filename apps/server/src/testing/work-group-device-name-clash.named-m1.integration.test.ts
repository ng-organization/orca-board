// 一台远端设备真名就叫 m1（跟主控机的代号撞上），用它自己的代号 m3 或设备编号指定：
// 查的和起终端的得是同一台（那台远端），或者直接拒绝并说怎么改；不能查主控机、终端却发到远端。经真后台、真 HTTP。
import { afterEach, expect, it } from "vitest";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { startGroup } from "./work-group-api-test-fixture.ts";
import {
  CONTROLLER, EXTRA_ID, addDevice, recordExecs, type SentExec,
} from "./work-group-device-name-clash-test-fixture.ts";
import { FakeDevice } from "./work-group-quote-fleet-test-fixture.ts";
import { AGY_MODELS, binding, call, runCleanups } from "./work-group-server-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, workerBody } from "./work-group-spawn-test-fixture.ts";
import { bootWiring, createWiringHarness } from "./work-group-wiring-test-fixture.ts";

afterEach(runCleanups);

/** 只对目标设备做的几种查验；主控机自己的 `hc --version` 不算。 */
const TARGET_PROBES = /Gemini|ioreg|agent-desktop|gh auth status|uname|\bmodels\b/u;

interface Seen {
  readonly res: ApiResult;
  /** 起出来的角色 / 旁活终端发给了哪台。 */
  readonly ran: readonly string[];
  readonly sent: readonly SentExec[];
}

/** 实际看到的和应该看到的：拒绝就什么终端都没起、说了怎么改；不拒绝就终端起在那台远端、目标查验也都发给它。 */
function sameDevice({ res, ran, sent }: Seen, terminals: number): { readonly actual: object; readonly wanted: object } {
  const probed = [...new Set(sent.filter((exec) => TARGET_PROBES.test(exec.command)).map((exec) => exec.to))];
  if (res.status >= 400 && res.status < 500) {
    return {
      actual: { ran, probedController: probed.includes(CONTROLLER), saysHowToFix: /rename/iu.test(res.text) },
      wanted: { ran: [], probedController: false, saysHowToFix: true },
    };
  }
  return {
    actual: { status: res.status, ran, probed },
    wanted: { status: 200, ran: Array.from({ length: terminals }, () => "m1"), probed: ["m1"] },
  };
}

const REFS = [{ how: "代号", machine: "m3" }, { how: "设备编号", machine: EXTRA_ID }];

it.each(REFS)("标准 4·gemini_app 起人按「$how」指定：预检查和终端是同一台", async ({ machine }) => {
  const h = await createWiringHarness();
  const sent = recordExecs(h.wiring.client);
  // 假设备按名字记事实：主控机也算一台装好了 Gemini App 的 Mac。
  h.wiring.prepareMac("m1");
  h.wiring.quote.devices.set("m1", new FakeDevice("m1", { os: "Darwin" }));
  const toml = [AGY_MODELS, "[roles.worker]", 'invocation = "gemini_app"', 'ai_program = "gemini_app"'].join("\n");
  const server = await bootWiring(h, { toml });
  const { groupId } = await startGroup(server);
  await addDevice(h, "m1", "after");
  const before = sent.length;

  const res = await spawn(server, groupId, workerBody({ machine }));

  const ran = h.wiring.roleRuns().map((run) => run.params.on ?? CONTROLLER);
  const { actual, wanted } = sameDevice({ res, ran, sent: sent.slice(before) }, 1);
  expect(actual, res.text.slice(0, 400)).toEqual(wanted);
});

const PATHS = ["查设备", "起人", "起旁活"] as const;

it.each(PATHS.flatMap((path) => REFS.map((ref) => ({ ...ref, path }))))(
  "标准 4 同一类·「$path」按「$how」指定：查验和终端是同一台",
  async ({ path, machine }) => {
    const h = await createSpawnHarness();
    const sent = recordExecs(h.spawn.client);
    const { server } = await bootSpawn(h, { roles: binding(EXTRA_ID, "agy-helium", "agy_swap", "1") });
    const { groupId } = await startGroup(server);
    await addDevice(h, "m1", "after");
    const before = sent.length;
    // 带上目录和输出文件，免得还要去问目标设备的家目录（假设备分不清远端 m1 和主控机的家）。
    const side = {
      role: "researcher", purpose: "check the device", prompt: "Write one line.", authorVendor: "openai", machine,
      cwd: "/srv/work", outputFile: "/srv/work/report.md",
    };
    const requests = {
      查设备: () => call(server, "POST", `/work-groups/devices/${machine}/check`, {}),
      起人: () => spawn(server, groupId, workerBody({ machine })),
      起旁活: () => api(server, "POST", "/side/start", { token: server.ownerToken, body: side }),
    };

    const res = await requests[path]();

    const ran = h.spawn.runs.map((run) => run.params.on ?? CONTROLLER);
    const { actual, wanted } = sameDevice({ res, ran, sent: sent.slice(before) }, path === "查设备" ? 0 : 1);
    expect(actual, res.text.slice(0, 400)).toEqual(wanted);
  },
);
