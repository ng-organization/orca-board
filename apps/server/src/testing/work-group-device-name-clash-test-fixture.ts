// 设备的名字、代号、编号撞上时的测试共用夹具：在假 herdr-core 上再加一台远端设备，记下每条命令实际发到哪台，
// 再照 `hc` 的命令格式核对报错里给的命令能不能照抄。只看接口外面看得到的东西。
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import type { Harness } from "./work-group-server-test-fixture.ts";

/** 后加的那台设备的编号（herdr-core 设备 id）。box2 启动时编成 m2，它编成 m3。 */
export const EXTRA_ID = "extra-core-id";

/** 撞名的那台排在设备列表里 box2 的前面还是后面。 */
export const ORDERS = ["before", "after"] as const;
type Order = (typeof ORDERS)[number];

export async function addDevice(h: Harness, name: string, order: Order): Promise<void> {
  const [box2] = await h.core.client.listMachines();
  if (box2 === undefined) throw new Error("the fake herdr-core lists no remote device");
  const extra = { ...box2, name, id: EXTRA_ID, host: "extra.invalid" };
  Reflect.set(h.core, "machines", () => (order === "before" ? [extra, box2] : [box2, extra]));
  await h.core.snapshot("reconnect");
}

export interface SentExec {
  /** 发给主控机自己时是 CONTROLLER，否则是发给 `hc` 的设备名。 */
  readonly to: string;
  readonly command: string;
}

export const CONTROLLER = "(controller)";

/** 要在起后台之前包上。记的是 herdr 端口收到的原参数：主控机和一台真叫 m1 的远端设备在这里分得开。 */
export function recordExecs(client: HerdrClientPort): readonly SentExec[] {
  const sent: SentExec[] = [];
  const inner = client.execOnMachine.bind(client);
  Reflect.set(client, "execOnMachine", (params: RemoteExecParams) => {
    sent.push({ to: params.onLocalCore === true ? CONTROLLER : params.machineName, command: params.argv.join(" ") });
    return inner(params);
  });
  return sent;
}

/** 回应里反引号括起来的 `hc …` 命令。 */
export function hcCommandsIn(res: ApiResult): readonly string[] {
  return [...res.text.matchAll(/`(hc [^`]*)`/gu)].map((match) => match[1] ?? "");
}

const NEW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/**
 * 原样敲下去跑不跑得通。`hc` 只认设备名：不认代号，缺参数、留占位符都跑不通（照 `hc machine <子命令> --help`）。
 * 改名的新名字还不能又撞上代号或别台的名字。
 */
export function runsAsWritten(command: string, names: readonly string[]): boolean {
  const [, first = "", second, device = "", newName = "", ...rest] = command.split(/\s+/u);
  if (first === "--version") return second === undefined;
  if (first === "update") return second === undefined || (second === "--version" && device !== "" && newName === "");
  if (first !== "machine") return false;
  if (second === "ls") return device === "";
  if (!names.includes(device) || rest.length > 0) return false;
  if (second === "update" || second === "login") return newName === "";
  return second === "rename" && NEW_NAME.test(newName) && !/^m[0-9]+$/u.test(newName) && !names.includes(newName);
}

export interface Refusal {
  readonly refused: boolean;
  /** 两台都认得出是哪台：box2 本来就叫 m2 这个代号，另一台要写出它的代号或编号（没洗过的回应写 box2 也算）。 */
  readonly namesBoth: boolean;
  readonly saysHowToFix: boolean;
  /** 给了命令、照抄却跑不通的那些。 */
  readonly brokenCommands: readonly string[];
}

export const GOOD_REFUSAL: Refusal = { refused: true, namesBoth: true, saysHowToFix: true, brokenCommands: [] };

/** 名叫 m2 的那台和代号是 m2 的 box2 撞上时，应有的拒绝长什么样。 */
export function readRefusal(res: ApiResult, howToFix: RegExp = /rename/iu): Refusal {
  return {
    refused: res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 404,
    namesBoth: /\bm2\b/u.test(res.text) && new RegExp(String.raw`\bm3\b|${EXTRA_ID}|box2`, "u").test(res.text),
    saysHowToFix: howToFix.test(res.text),
    brokenCommands: hcCommandsIn(res).filter((command) => !runsAsWritten(command, ["box2", "m2"])),
  };
}
