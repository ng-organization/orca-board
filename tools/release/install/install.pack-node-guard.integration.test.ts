// #1167 验收预写（标准 4）：`runReleasePackage` 不收真 node 二进制。把一百多 MB 的 node 交给打包脚本，压缩、算摘要、冒烟解包全挤进同一步，机器一忙就撞时限；
// 所以夹具要在起打包子进程之前就拒绝，并说清该怎么做。对实现只做这几条约定（其余一概不锁）：
// 1. 拒绝的方式不限：抛错，或返回非零退出码并把原因写进 stderr，都算。
// 2. 报错里要提到改用小脚本（writeNodeShim / shim / 小脚本，任一即可），不锁整句措辞；按大小还是按文件头判断、线划在哪，也不锁。
// 3. 指向真 node 的软链等同真 node（打包时会跟着软链把整份内容拷进去）。
// 怎么看出「起没起打包子进程」：
// - 真 node：PATH 最前面放一个记一行账就退出 1 的假 pnpm。打包子进程导出干净提交后马上就要调它，所以没拦住时看得出来，又不会真的整仓构建。
// - 小脚本：故意给一个不存在的公钥，子进程一起来就会自己报缺公钥（半秒内），不必等它导出整个仓库。
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { HOST_TARGET, newKeyPair, pemOf, runReleasePackage, writeNodeShim } from "./install-release.e2e-helper.ts";

let work: string;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "orca-verify-1167-"));
  const bin = join(work, "bin");
  await mkdir(bin);
  await writeExecutableScript(join(bin, "pnpm"), `#!/bin/sh\necho "$*" >> '${join(work, "pnpm.log")}'\nexit 1\n`);
  await writeFile(join(work, "pnpm.log"), "");
  await writeFile(join(work, "key.pub.pem"), pemOf(newKeyPair()));
  vi.stubEnv("PATH", [bin, process.env["PATH"] ?? ""].join(delimiter));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(work, { recursive: true, force: true });
});

interface Attempt { readonly failed: boolean; readonly message: string; readonly packagingStarted: boolean }
async function attemptPack(nodeBinPath: string, publicKeyFile: string): Promise<Attempt> {
  const outcome = await runReleasePackage({ outDir: join(work, "out"), version: "0.1.0", seq: 1, publicKeyPath: join(work, publicKeyFile), nodeBinPath, target: HOST_TARGET })
    .then((res) => ({ failed: res.code !== 0, message: res.stderr }), (err: unknown) => ({ failed: true, message: String(err) }));
  const pnpmLog = await readFile(join(work, "pnpm.log"), "utf8");
  return { ...outcome, packagingStarted: pnpmLog.includes("install") || outcome.message.includes("验签公钥") };
}

const REAL_NODES: readonly { readonly label: string; readonly nodeBin: () => Promise<string> }[] = [
  { label: "the node binary itself", nodeBin: () => Promise.resolve(process.execPath) },
  { label: "a symlink to the node binary", nodeBin: async () => {
    const linked = join(work, "node-link");
    await symlink(process.execPath, linked);
    return linked;
  } },
];

it.each(REAL_NODES)("criterion 4: runReleasePackage rejects $label before starting the packaging child and says to use a small script instead", async ({ nodeBin }) => {
  const attempt = await attemptPack(await nodeBin(), "key.pub.pem");
  expect({ failed: attempt.failed, packagingStarted: attempt.packagingStarted }, attempt.message).toEqual({ failed: true, packagingStarted: false });
  expect(attempt.message).toMatch(/shim|小脚本/iu);
});

it("criterion 4: runReleasePackage still starts the packaging child for a small node script", async () => {
  const attempt = await attemptPack(await writeNodeShim(join(work, "node-shim")), "missing.pub.pem");
  expect(attempt.packagingStarted, attempt.message).toBe(true);
});
