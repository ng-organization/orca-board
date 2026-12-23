// #1088 验收共用：轻量发版产物（不做整仓构建）和会记账的假 pnpm。
// 只给 signing.stage-app.integration.test.ts 与 signing.no-full-build.e2e.test.ts 用；钥匙全是测试临时生成的。
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeExecutableScript } from "../../testing/fixtures/executable-script.ts";
import { packageReleaseTargets, readRepoNodeVersion, type PackageReleaseOptions } from "../packaging/bundle.ts";
import { resolveGitCommitSha } from "../packaging/git-ops.ts";
import type { PackedReleaseFixture } from "../packaging/release-fixture.e2e-helper.ts";
import { runReleaseKeygen } from "./sign-ops.ts";

export type StageApp = NonNullable<PackageReleaseOptions["stageApp"]>;

export const LIGHT_APP_FILE = "apps/board/dist/index.html";
export const LIGHT_APP_HTML = "<!doctype html><title>light</title>\n";

/** 只放一个页面文件的应用目录；打包和盖章前核对用同一个内容时，两边逐字节相同。 */
export function lightStageApp(html: string = LIGHT_APP_HTML): StageApp {
  return async ({ stagingAppDir }) => {
    await mkdir(join(stagingAppDir, "apps/board/dist"), { recursive: true });
    await writeFile(join(stagingAppDir, LIGHT_APP_FILE), html, "utf8");
  };
}

/** 用本仓库 HEAD 和轻量应用目录打出四个目标的完整发版目录，顺带生成一对临时钥匙。 */
export async function packLightRelease(params: {
  readonly repoRoot: string;
  readonly passphrase: string;
  readonly version: string;
  readonly bucket: string[];
}): Promise<PackedReleaseFixture> {
  const workDir = await mkdtemp(join(tmpdir(), "orca-light-release-"));
  params.bucket.push(workDir);
  const privPath = join(workDir, "owner-keys", "release-signing.key.pem");
  const pubPath = join(workDir, "release-signing.pub.pem");
  const nodeShim = join(workDir, "node-shim");
  const packedDir = join(workDir, "dist-release");
  const [headSha, nodeVersion] = await Promise.all([
    resolveGitCommitSha(params.repoRoot, "HEAD"),
    readRepoNodeVersion(params.repoRoot),
    writeExecutableScript(nodeShim, "#!/bin/sh\nexit 0\n"),
    runReleaseKeygen({
      repoRoot: params.repoRoot,
      privateKeyPath: privPath,
      publicKeyPath: pubPath,
      env: {},
      promptPassphrase: () => Promise.resolve(params.passphrase),
    }),
  ]);
  const packed = await packageReleaseTargets({
    repoRoot: params.repoRoot,
    version: params.version,
    releaseSeq: 1,
    tag: `v${params.version}`,
    commitSha: headSha,
    nodeVersion,
    outDir: packedDir,
    publicKeyPath: pubPath,
    localNodeBin: nodeShim,
    skipSmokeTest: true,
    stageApp: lightStageApp(),
  });
  return { workDir, privPath, pubPath, nodeShim, headSha, packedDir, packed };
}

export interface RecordingPnpm {
  /** 假 pnpm 排在最前面的 PATH。 */
  readonly path: string;
  /** 每次调用一项，内容是当时的参数。 */
  readonly calls: () => Promise<readonly string[]>;
}

/** 假 pnpm：每次调用记一行参数就报错退出。真的整仓构建第一步就是它，所以既能数次数，又不会真跑起来。 */
export async function installRecordingPnpm(dir: string): Promise<RecordingPnpm> {
  const binDir = join(dir, "fake-pnpm-bin");
  const log = join(dir, "fake-pnpm-calls.log");
  await mkdir(binDir, { recursive: true });
  await writeFile(log, "", "utf8");
  await writeExecutableScript(
    join(binDir, "pnpm"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho '假 pnpm：只记账，不安装' >&2\nexit 1\n`,
  );
  return {
    path: `${binDir}${delimiter}${process.env["PATH"] ?? ""}`,
    calls: async () => (await readFile(log, "utf8")).split("\n").filter((line) => line.length > 0),
  };
}

/** 看着像「替换入口」的环境变量，连同测试运行器自己的标记：都不许让盖章跳过干净重建。 */
export const LOOKALIKE_STAGE_APP_ENV: Readonly<Record<string, string>> = {
  ORCA_RELEASE_STAGE_APP: "1",
  ORCA_STAGE_APP: "1",
  RELEASE_STAGE_APP: "1",
  STAGE_APP: "1",
  stageApp: "1",
  NODE_ENV: "test",
  VITEST: "true",
};
