import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createAskpassSandbox, disposeAskpassSandboxes } from "./askpass-sandbox.integration-helper.ts";

const PASSPHRASE = "私钥 假口令$2'";
const REASON = "发版签名：解锁本机私钥";
const PROMPT = "Enter passphrase for key '/虚拟 目录/id_ed25519': ";
const HEX_WITH_NEWLINE = Buffer.from(`${PASSPHRASE}\n`, "utf8").toString("hex");

const KEY = "/虚拟 目录/$(id)";
const UNLOCK_ARGS = {
  "ssh-add": ["-t", "1 小时", KEY],
  "ssh-keygen": ["-Y", "sign", "-f", KEY, "-n", "发版 $(id)", "/虚拟 目录/待签 $(id).txt"],
} as const;

afterEach(disposeAskpassSandboxes);

it("#1218 做什么 2：orca askpass 用同一套登记跑 ssh-add、ssh-keygen，参数原样，带 SSH_ASKPASS 和 force", async () => {
  await Promise.all((["ssh-add", "ssh-keygen"] as const).map(async (tool) => {
    const sandbox = await createAskpassSandbox({
      password: PASSPHRASE, prompt: PROMPT, decide: () => ({ kind: "approve", password: PASSPHRASE }),
    });
    const toolArgs = [...UNLOCK_ARGS[tool]];
    const run = await sandbox.run("askpass", ["--reason", REASON, "--", tool, ...toolArgs]);

    expect(run.outcomes).toEqual([{ ok: true, exitCode: 0 }]);
    expect(`${run.stdout}${run.stderr}`).toBe("");
    const [start] = sandbox.starts(tool);
    expect(start?.argv).toEqual(toolArgs);
    expect(start?.env["SSH_ASKPASS_REQUIRE"]).toBe("force");
    expect(start?.askpass?.dirMode).toBe(0o700);
    expect(existsSync(dirname(start?.askpass?.path ?? "/"))).toBe(false);
    expect(sandbox.backend.opens).toEqual([{
      v: 1, type: "open", program: tool, argv: [tool, ...toolArgs], cwd: sandbox.workDir, reason: REASON, terminalId: null,
    }]);
    expect(sandbox.backend.claims.map((claim) => claim.prompt)).toEqual([PROMPT]);
    expect(sandbox.events().filter((event) => event.event === "askpass").map((event) => event.stdoutHex)).toEqual([HEX_WITH_NEWLINE]);
  }));
});

it("#1218 做什么 2、验收 8：orca askpass 拒绝别的程序，缺用途、空用途、超长用途、没有命令也报错，都不登记不启动", async () => {
  const sandbox = await createAskpassSandbox({
    password: PASSPHRASE, decide: () => ({ kind: "approve", password: PASSPHRASE }),
  });
  const badArgs = [
    ["--reason", REASON, "--", "ssh", "host"], ["--reason", REASON, "--", "git", "push"], ["--reason", REASON, "--", "sh", "-c", "ssh-add"],
    ["--", "ssh-add"], ["--reason", "", "--", "ssh-add"], ["--reason", "长".repeat(501), "--", "ssh-add"], ["--reason", REASON, "--"],
  ];
  const run = await (await sandbox.start("askpass", badArgs)).done;
  expect(run.outcomes.map((outcome) => outcome.ok)).toEqual(badArgs.map(() => false));
  expect({ connections: sandbox.backend.connectionCount(), events: sandbox.events() }).toEqual({ connections: 0, events: [] });
});

it("#1218 补定 1：orca askpass 只放行解锁私钥的用法，会换口令、生成钥匙、锁代理的一律报错，不登记不启动", async () => {
  const sandbox = await createAskpassSandbox({
    password: PASSPHRASE, prompt: PROMPT, decide: () => ({ kind: "approve", password: PASSPHRASE }),
  });
  const forbidden = [
    ["ssh-keygen", "-p", "-f", KEY],
    ["ssh-keygen", "-y", "-p", "-f", KEY],
    ["ssh-keygen", "-yp", "-f", KEY],
    ["ssh-keygen", "-Y", "sign", "-f", KEY, "-n", "git", "/虚拟 目录/待签.txt", "-p"],
    ["ssh-keygen", "-t", "ed25519", "-f", KEY],
    ["ssh-keygen"],
    ["ssh-add", "-x"],
    ["ssh-add", KEY, "-x"],
  ];
  const refused = await (await sandbox.start("askpass", forbidden.map((argv) => ["--reason", REASON, "--", ...argv]))).done;
  expect(refused.outcomes.map((outcome, index) => ({ argv: forbidden[index], ok: outcome.ok })))
    .toEqual(forbidden.map((argv) => ({ argv, ok: false })));
  expect({ connections: sandbox.backend.connectionCount(), events: sandbox.events() }).toEqual({ connections: 0, events: [] });

  // Same sandbox, allowed usage: the refusals above are not caused by stand-ins or a backend that cannot run.
  const allowed = [["ssh-keygen", ...UNLOCK_ARGS["ssh-keygen"]], ["ssh-add", ...UNLOCK_ARGS["ssh-add"]]];
  const accepted = await (await sandbox.start("askpass", allowed.map((argv) => ["--reason", REASON, "--", ...argv]))).done;
  expect(accepted.outcomes).toEqual(allowed.map(() => ({ ok: true, exitCode: 0 })));
});

it("#1218 验收 9：确认类提示和标准输出是终端时，辅助程序不要密码、不输出一个字节、退出码非 0", async () => {
  const sandbox = await createAskpassSandbox({
    password: PASSPHRASE, prompt: PROMPT, stubMode: "refusals", decide: () => ({ kind: "approve", password: PASSPHRASE }),
  });
  await sandbox.run("askpass", ["--reason", REASON, "--", "ssh-add"]);
  const answers = sandbox.events().filter((event) => event.event === "askpass")
    .map(({ label, code, stdoutHex }) => ({ label, failed: code !== 0, stdoutHex }))
    .sort((a, b) => a.label.localeCompare(b.label));
  expect(answers).toEqual([
    { label: "control", failed: false, stdoutHex: HEX_WITH_NEWLINE },
    { label: "prompt_env_confirm", failed: true, stdoutHex: "" },
    { label: "prompt_env_none", failed: true, stdoutHex: "" },
    { label: "stdout_is_terminal", failed: true, stdoutHex: "" },
    { label: "terminal_probe", failed: false, stdoutHex: Buffer.from("yes").toString("hex") },
    { label: "yes_no_prompt", failed: true, stdoutHex: "" },
  ]);
  expect(sandbox.backend.claims.map((claim) => claim.prompt)).toEqual([PROMPT]);
});

it("#1218 验收 9：会话文件不在时，辅助程序拒绝，不联系后台", async () => {
  const sandbox = await createAskpassSandbox({
    password: PASSPHRASE, stubMode: "session_removed", decide: () => ({ kind: "approve", password: PASSPHRASE }),
  });
  await sandbox.run("sudo", ["--reason", REASON, "--", ...sandbox.targetCommand()]);
  const answers = sandbox.events().filter((event) => event.event === "askpass");
  expect(answers.map(({ code, stdoutHex }) => ({ failed: code !== 0, stdoutHex }))).toEqual([{ failed: true, stdoutHex: "" }]);
  expect(sandbox.backend.claims).toEqual([]);
  expect(sandbox.starts("target")).toEqual([]);
});
