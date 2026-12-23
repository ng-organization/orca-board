import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { executeAskpassCommand } from "./askpass-command.ts";
import { createAskpassWorld, disposeAskpassWorlds, type AskpassWorld } from "./askpass-world.integration-helper.ts";

const KEY = "/虚拟 目录/id_ed25519";
const SIGN = ["-Y", "sign", "-f", KEY, "-n", "file"];

/** The tools point at missing files: an accepted usage registers and then ends in launch_failed. */
async function reasonFor(world: AskpassWorld, command: readonly string[]): Promise<unknown> {
  const result = await executeAskpassCommand({
    args: ["--reason", "解锁本机私钥", "--", ...command], socketPath: world.socketPath, cwd: world.root,
    sshAddPath: join(world.root, "missing-ssh-add"), sshKeygenPath: join(world.root, "missing-ssh-keygen"),
  });
  return result.ok ? "ran" : result.failure.envelope.error.params["reason"];
}

afterEach(disposeAskpassWorlds);

it.each([
  ["不带参数会生成新钥匙", ["ssh-keygen"]],
  ["换口令", ["ssh-keygen", "-p", "-f", KEY]],
  ["先换口令、后打印公钥", ["ssh-keygen", "-y", "-p", "-f", KEY]],
  ["连写", ["ssh-keygen", "-yp", "-f", KEY]],
  ["连写带值", ["ssh-keygen", "-y", `-f${KEY}`]],
  ["签名后面跟换口令", ["ssh-keygen", ...SIGN, "-p", "data"]],
  ["待签文件后面跟换口令", ["ssh-keygen", ...SIGN, "data", "-p"]],
  ["生成新钥匙", ["ssh-keygen", "-t", "ed25519", "-f", KEY]],
  ["命令行带新口令", ["ssh-keygen", "-y", "-f", KEY, "-N", "假口令"]],
  ["命令行带旧口令", ["ssh-keygen", "-y", "-f", KEY, "-P", "假口令"]],
  ["别的 -Y 动作", ["ssh-keygen", "-Y", "verify", "-f", KEY, "-n", "file", "data"]],
  ["签名和打印公钥混用", ["ssh-keygen", ...SIGN, "-y", "data"]],
  ["同一个选项写两次", ["ssh-keygen", "-y", "-f", KEY, "-f", "other"]],
  ["签名缺钥匙", ["ssh-keygen", "-Y", "sign", "-n", "file", "data"]],
  ["签名缺用途名", ["ssh-keygen", "-Y", "sign", "-f", KEY, "data"]],
  ["签名缺待签文件", ["ssh-keygen", ...SIGN]],
  ["打印公钥缺钥匙", ["ssh-keygen", "-y"]],
  ["打印公钥多带文件", ["ssh-keygen", "-y", "-f", KEY, "data"]],
  ["选项的值其实是选项", ["ssh-keygen", "-y", "-f", "-p"]],
  ["选项缺值", ["ssh-add", "-t"]],
  ["用 -- 隔开", ["ssh-keygen", "-y", "-f", KEY, "--"]],
  ["锁住代理", ["ssh-add", "-x"]],
  ["解锁代理", ["ssh-add", "-X"]],
  ["ssh-add 连写", ["ssh-add", "-cx"]],
  ["文件后面再跟选项", ["ssh-add", KEY, "-x"]],
  ["从标准输入读钥匙", ["ssh-add", "-"]],
  ["空文件名", ["ssh-add", ""]],
])("只放行解锁私钥的用法，%s 不登记也不启动", async (_label, command) => {
  const world = await createAskpassWorld("假口令");
  expect(await reasonFor(world, command)).toBe("unsupported_usage");
  expect(world.backend.connectionCount()).toBe(0);
});

it("支持的几种用法照常登记，参数原样，顺序不限", async () => {
  const world = await createAskpassWorld("假口令");
  const commands = [
    ["ssh-keygen", ...SIGN, "data"],
    ["ssh-keygen", "-O", "hashalg=sha512", "data", "-n", "file", "-O", "print-pubkey", "-f", KEY, "-Y", "sign"],
    ["ssh-keygen", "-y", "-f", KEY], ["ssh-keygen", "-f", KEY, "-y"],
    ["ssh-add"], ["ssh-add", KEY, "other key"], ["ssh-add", "-t", "1h", "-c", "-q", "-v", KEY],
  ];
  const reasons: unknown[] = [];
  for (const command of commands) reasons.push(await reasonFor(world, command));
  expect(reasons).toEqual(commands.map(() => "launch_failed"));
  expect(world.backend.opens.map((open) => open.argv)).toEqual(commands);
});
