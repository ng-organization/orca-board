// 工作组测试共用夹具：把后台投放给角色的单文件轻量 orca 还原到本机，用 node 真跑，旁边配一个只记参数的假 hc。
// 测试环境没有 Tailscale：投放时写进环境与凭证的后台地址，只把主机部分换成测试后台，路径前缀保持投放时的样子。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { buildThinOrcaCliScript } from "../service/work-group-thin-cli.ts";
import type { StagedAssets } from "./work-group-spawn-test-fixture.ts";

interface FakeHc {
  /** 放进 PATH 最前面的目录。 */
  readonly bin: string;
  /** 每次调用的参数，按先后。 */
  readonly calls: () => readonly (readonly string[])[];
}

export interface StagedCli {
  readonly script: string;
  readonly env: Readonly<Record<string, string>>;
  readonly hc: FakeHc;
}

interface ThinRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const ARG_END = "\u001f";

/** 只记参数的假 hc：`hc get` 回空标签，其余一律退出 0。 */
function installFakeHc(dir: string): FakeHc {
  const bin = join(dir, "fake-bin");
  const log = join(dir, "hc-calls.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "hc"), [
    "#!/bin/sh",
    `printf '%s\\037' "$@" >> '${log}'`,
    `printf '\\n' >> '${log}'`,
    'if [ "$1" = get ]; then printf \'{"labels":{}}\\n\'; fi',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  const calls = (): readonly (readonly string[])[] => {
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0).map((line) => line.split(ARG_END).slice(0, -1));
  };
  return { bin, calls };
}

function moveOrigin(url: string, origin: string): string {
  return `${origin}${new URL(url).pathname.replace(/\/$/u, "")}`;
}

/** 把投放给角色终端 `address` 的脚本与凭证还原到 `dir`：凭证其余内容照旧，后台地址换成 `origin`，PATH 最前面放假 hc。 */
export function restoreStagedCli(dir: string, assets: StagedAssets, address: string, origin: string): StagedCli {
  const hc = installFakeHc(dir);
  const script = join(dir, "orca");
  const tokenFile = join(dir, "credential.json");
  writeFileSync(script, assets.script.data, { mode: 0o700 });
  const credential = parseJson(assets.credential.data.toString("utf8"), z.looseObject({}));
  writeFileSync(tokenFile, JSON.stringify({ ...credential, backendUrl: moveOrigin(assets.backendUrl, origin) }), { mode: 0o600 });
  const env = {
    ...z.record(z.string(), z.string()).parse(assets.env), PATH: `${hc.bin}:/usr/bin:/bin`, HOME: dir,
    HC_TERMINAL_ID: address.slice(address.indexOf("/") + 1),
    ORCA_API_URL: moveOrigin(assets.env.ORCA_API_URL, origin), ORCA_TOKEN_FILE: tokenFile,
  };
  return { script, env, hc };
}

/** 不经派角色投放，直接拿一份凭证连测试后台：在 `dir` 里放现生成的脚本和凭证，默认的组是 `groupId`。PATH 里没有假 hc。 */
export function stageThinCli(dir: string, baseUrl: string, token: string, groupId: string): Pick<StagedCli, "script" | "env"> {
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "orca");
  const tokenFile = join(dir, "credential.json");
  const backendUrl = `${baseUrl}/api`;
  writeFileSync(script, buildThinOrcaCliScript(), { mode: 0o700 });
  writeFileSync(tokenFile, JSON.stringify({ token, backendUrl }), { mode: 0o600 });
  return { script, env: { PATH: "/usr/bin:/bin", HOME: dir, ORCA_TOKEN_FILE: tokenFile, ORCA_API_URL: backendUrl, ORCA_WORK_GROUP_ID: groupId } };
}

/** 用 node 跑一次轻量 orca；超时或被信号杀掉时 code 记 1。 */
export function runThinCli(cli: Pick<StagedCli, "script" | "env">, args: readonly string[], timeoutMs = 4_000): Promise<ThinRun> {
  return new Promise((done) => {
    execFile(process.execPath, [cli.script, ...args], { env: cli.env, timeout: timeoutMs }, (err, stdout, stderr) => {
      done({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
  });
}
