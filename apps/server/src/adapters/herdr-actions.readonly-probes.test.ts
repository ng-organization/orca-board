// 验收测试：#834（#746 M2）第 1 条——herdr-actions.ts 只读版本 / 模型探针窄白名单，不放宽禁跑保护。
// 纯函数测试：只调 assertRemoteExecCommandAllowed，不起进程、不碰本机真实 herdr。
//
// 契约（照 #449 CLAUDE_SLASH_COMMANDS_PROBE_ARGS 的精确匹配模式）：
//   - FORBIDDEN_REMOTE_EXEC_BINS（claude、agy、antigravity、antigravity-cli、codex、hc、herdr、herdr-core）仍默认拒绝；
//   - 只放行下列 argv 原样（参数一个不多、一个不少）：
//       hc --version | hc -V
//       agy|antigravity|antigravity-cli  models | models --plain | --version
//       claude --version，以及既有 claude + CLAUDE_SLASH_COMMANDS_PROBE_ARGS
//       codex --version
//   - 以上二进制的其余一切调用（含经 env / nohup / timeout 等包装的）一律抛 RemoteExecCommandDeniedError。
import { describe, expect, it } from "vitest";
import {
  CLAUDE_SLASH_COMMANDS_PROBE_ARGS,
  RemoteExecCommandDeniedError,
  assertRemoteExecCommandAllowed,
} from "./herdr-actions.ts";

type Argv = readonly string[];

const AGY_FAMILY: readonly string[] = ["agy", "antigravity", "antigravity-cli"];

const ALLOWED_PROBES: readonly Argv[] = [
  ["hc", "--version"],
  ["hc", "-V"],
  ...AGY_FAMILY.flatMap((bin): Argv[] => [[bin, "models"], [bin, "models", "--plain"], [bin, "--version"]]),
  ["claude", "--version"],
  ["claude", ...CLAUDE_SLASH_COMMANDS_PROBE_ARGS],
  ["codex", "--version"],
];

const DENIED_DIRECT: readonly Argv[] = [
  ["hc"],
  ["hc", "run", "--", "claude"],
  ["hc", "kill", "t1"],
  ["hc", "send", "t1", "hi"],
  ["hc", "machine", "update", "devbox"],
  ["hc", "--version", "run"],
  ["hc", "-V", "kill", "t1"],
  ["hc", "models", "--plain"],
  ["agy"],
  ["agy", "run"],
  ["agy", "--model", "fast"],
  ["agy", "-p", "hi"],
  ["agy", "models", "--plain", "--model", "fast"],
  ["agy", "models", "run"],
  ["agy", "--version", "run"],
  ["antigravity", "run"],
  ["antigravity", "--help"],
  ["antigravity-cli", "chat"],
  ["antigravity-cli", "models", "--plain", "extra"],
  ["claude"],
  ["claude", "-p", "hi"],
  ["claude", "--print", "hi"],
  ["claude", "--version", "-p", "hi"],
  ["claude", "models"],
  ["codex"],
  ["codex", "exec", "ls"],
  ["codex", "--version", "exec", "ls"],
  ["codex", "models"],
  ["herdr", "--version"],
  ["herdr-core", "--version"],
  ["/opt/bin/herdr", "run"],
  ["HC", "run"],
  ["/usr/local/bin/hc", "kill", "t1"],
];

const DENIED_WRAPPED: readonly Argv[] = [
  ["env", "FOO=1", "hc", "run", "claude"],
  ["env", "-u", "HOME", "hc", "kill", "t1"],
  ["env", "claude", "-p", "hi"],
  ["env", "FOO=1", "codex", "exec", "ls"],
  ["env", "--", "agy", "run"],
  ["nohup", "agy", "run"],
  ["nohup", "/usr/local/bin/hc", "run"],
  ["nohup", "claude", "-p", "hi"],
  ["nohup", "codex", "exec", "ls"],
  ["timeout", "10", "agy", "run"],
  ["sudo", "-u", "ai", "hc", "kill", "t1"],
  ["command", "antigravity-cli", "chat"],
];

function cases(argvs: readonly Argv[]): readonly { readonly name: string; readonly argv: Argv }[] {
  return argvs.map((argv) => ({ name: argv.join(" "), argv }));
}

describe("第 1 条：只读探针窄白名单", () => {
  it.each(cases(ALLOWED_PROBES))("放行 $name", ({ argv }) => {
    expect(() => { assertRemoteExecCommandAllowed(argv); }).not.toThrow();
  });

  it.each(cases(DENIED_DIRECT))("继续拒绝 $name", ({ argv }) => {
    expect(() => { assertRemoteExecCommandAllowed(argv); }).toThrow(RemoteExecCommandDeniedError);
  });

  it.each(cases(DENIED_WRAPPED))("经包装也继续拒绝 $name", ({ argv }) => {
    expect(() => { assertRemoteExecCommandAllowed(argv); }).toThrow(RemoteExecCommandDeniedError);
  });

  it("保留 #449 的 claude 斜杠命令探针参数原样不变", () => {
    expect([...CLAUDE_SLASH_COMMANDS_PROBE_ARGS]).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
    ]);
  });
});
