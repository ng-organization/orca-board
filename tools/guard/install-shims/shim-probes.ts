import { runGitleaksStdin } from "@orca-board/leak-scan";
import { captureCommand } from "../scan/types.ts";

export {
  checkBinaryPathTrust,
  checkPathOwnerTrusted,
  evaluateStatTrust,
  isExclusiveUpgFromEtc,
  loadSystemPathTrustPolicy,
  type PathTrustPolicy,
} from "../scan/path-trust.ts";

function buildProbeGitHubToken(): string {
  return ["ghp", "_", "InstallProbe9", "AbCdEf1234", "GhIjKl5678", "MnOpQr90"].join("");
}

export async function verifyNodeBinary(
  nodeBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const res = await captureCommand(nodeBin, ["--version"], cwd, env);
  if (res.exitCode !== 0 || !/^v\d+\.\d+\.\d+/i.test(res.stdout.trim())) {
    return "指定的 node 可执行文件无效（--version 校验失败）";
  }
  return null;
}

export async function verifyBashBinary(
  bashBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const res = await captureCommand(bashBin, ["--version"], cwd, env);
  if (res.exitCode !== 0 || !/\bbash\b/i.test(res.stdout)) {
    return "指定的 bash 可执行文件无效（--version 校验失败）";
  }
  return null;
}

export async function verifyGhBinary(
  ghBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const res = await captureCommand(ghBin, ["--version"], cwd, env);
  if (res.exitCode !== 0 || !/^gh version\s+\d+\.\d+/i.test(res.stdout.trim())) {
    return "指定的 gh 可执行文件无效（--version 校验失败）";
  }
  return null;
}

export async function verifyGitleaksBinary(
  gitleaksBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const verRes = await captureCommand(gitleaksBin, ["version"], cwd, env);
  if (verRes.exitCode !== 0 || !/^v?\d+\.\d+\.\d+/i.test(verRes.stdout.trim())) {
    return "指定的 gitleaks 可执行文件无效（version 校验失败）";
  }
  const probeOutcome = await runGitleaksStdin({
    mode: "default",
    input: Buffer.from(`token=${buildProbeGitHubToken()}\n`, "utf8"),
    env,
    gitleaksBin,
  });
  if (
    probeOutcome.kind !== "leaks" ||
    !probeOutcome.findings.some((finding) => finding.RuleID === "github-pat")
  ) {
    return "指定的 gitleaks 探针校验失败（未能检出测试密钥，怀疑为无效或伪造二进制）";
  }
  return null;
}
