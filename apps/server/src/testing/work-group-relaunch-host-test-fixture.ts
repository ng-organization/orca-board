// 换号重起测试共用夹具：直接调 relaunchQuotaExhaustedLead 的验收测试，从这里拿跟宿主打交道的那几项入参。
// 重起多要后台接线、或假核心要多补能力时只改这里，测试本身不动。
import type { HerdrWire } from "../adapters/herdr/herdr-wire-test-fixture.ts";
import type { relaunchQuotaExhaustedLead } from "../service/work-group-supervisor-relaunch.ts";
import type { FakeWorkGroupCore } from "./work-group-core-test-fixture.ts";

type RelaunchInput = Parameters<typeof relaunchQuotaExhaustedLead>[0];

/** `wire` 是接在 `core` 上的假连接：发出去的话从它走，断言也看它。 */
export function relaunchHostInput(core: FakeWorkGroupCore, wire: HerdrWire): Pick<RelaunchInput, "herdrClient" | "herdrDispatch"> {
  return { herdrClient: core.client, herdrDispatch: wire.dispatch };
}
