// 真 git 不好造的三种情形（#1320），把 git 换成假命令来测：
// - 令牌不进命令行和报错（本机的 git 替身不放行 GIT_CONFIG_*，所以不能用真 git）；
// - 总被别人抢先时有次数上限，用完抛错；
// - git 起了子进程再卡住，到时限连子进程一起收掉（真 git 直连 git:// 时没有子进程，只杀外层也看不出来）。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { readLowestRecord, writeLowestRecord } from "./lowest-record.ts";

const TOKEN = "sample-token-1320";
const ENCODED = Buffer.from(`x-access-token:${TOKEN}`, "utf8").toString("base64");

let dir: string;

/** listing 是假 ls-remote 要跑的一行；推送一律失败。每次调用的参数和授权相关的环境各记一行。 */
async function useFakeGit(listing: string): Promise<void> {
  await writeExecutableScript(join(dir, "git"), [
    "#!/bin/sh",
    `echo "$*" >> '${dir}/args'`,
    `echo "$1 [$GIT_CONFIG_KEY_0] [$GIT_CONFIG_VALUE_0]" >> '${dir}/auth'`,
    'case "$1" in',
    `  ls-remote) ${listing} ;;`,
    "  push) echo 'remote: denied' >&2; exit 1 ;;",
    "  *) echo 1111111111111111111111111111111111111111 ;;",
    "esac",
    "",
  ].join("\n"));
  vi.stubEnv("PATH", [dir, process.env["PATH"] ?? ""].join(delimiter));
}

const linesOf = async (name: string): Promise<readonly string[]> =>
  (await readFile(join(dir, name), "utf8")).split("\n").filter((line) => line.length > 0);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "orca-dup-push-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("令牌只经环境变量交给推送那一步、只对 GitHub 的网址生效，命令行参数和报错里都没有；没人抢先却推不上去就不重试", async () => {
  vi.stubEnv("GITHUB_TOKEN", TOKEN);
  vi.stubEnv("GITHUB_SERVER_URL", "https://github.com");
  await useFakeGit(":");
  const failure: unknown = await writeLowestRecord({ cwd: dir, percentage: 3 }).catch((err: unknown) => err);

  expect(String(failure)).toContain("remote: denied");
  for (const text of [String(failure), await readFile(join(dir, "args"), "utf8")]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(ENCODED);
  }
  const authed = (await linesOf("auth")).filter((line) => !line.endsWith("[] []"));
  expect(authed).toEqual([`push [http.https://github.com/.extraheader] [AUTHORIZATION: basic ${ENCODED}]`]);
});

it("每次推之前都被别人换掉：试满 5 次就抛错，不会一直转", async () => {
  // 每问一次换一个提交号：拿已经记了几行参数当号码。
  await useFakeGit(`printf '%040d\\trefs/orca-board/lowest-test-dup\\n' "$(wc -l < '${dir}/args')"`);
  await expect(writeLowestRecord({ cwd: dir, percentage: 3 })).rejects.toThrow("remote: denied");
  const pushes = (await linesOf("args")).filter((line) => line.startsWith("push "));
  expect(pushes).toHaveLength(5);
  expect(pushes.filter((line) => !line.includes("--force-with-lease=refs/orca-board/lowest-test-dup:"))).toEqual([]);
});

it("读超时：git 自己起的子进程也收掉，不只杀外层", async () => {
  const pidFile = join(dir, "child-pid");
  await writeExecutableScript(join(dir, "git"), `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nwait\n`);
  vi.stubEnv("PATH", [dir, process.env["PATH"] ?? ""].join(delimiter));
  expect(await readLowestRecord({ cwd: dir, timeoutMs: 1_000 })).toMatchObject({ ok: false, kind: "timeout" });
  const childPid = Number(await readFile(pidFile, "utf8"));
  expect(childPid).toBeGreaterThan(0);
  await expect.poll(() => {
    try {
      return process.kill(childPid, 0);
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ESRCH") return false;
      throw err;
    }
  }).toBe(false);
});
