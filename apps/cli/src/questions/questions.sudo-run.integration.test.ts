import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createAskpassSandbox, disposeAskpassSandboxes } from "./askpass-sandbox.integration-helper.ts";

const PASSWORD = `假密码-Pa ss$1"'`;
const PASSWORD_FRAGMENTS = ["假密码", "Pa ss"];
const REASON = "安装依赖：brew 需要写系统目录，**只这一次。**";
const TRICKY_ARGS = [
  "含 空格", `"双引号" '单引号'`, "第一行\n第二行", "-rf", "--", "--reason", "$(touch pwned)", "`id`", "*", "", "\\",
];

afterEach(disposeAskpassSandboxes);

it("#1218 验收 1、3、11：参数逐个原样、标准输入输出和退出码透传，密码字节一致且不出现在输出里", async () => {
  const sandbox = await createAskpassSandbox({
    password: PASSWORD,
    decide: () => ({ kind: "approve", password: PASSWORD }),
    prompt: "[sudo] 请输入密码: ",
    workDirName: "工作 目录",
    env: { HC_TERMINAL_ID: "t42" },
  });
  const command = sandbox.targetCommand(...TRICKY_ARGS);
  const run = await sandbox.run("sudo", ["--reason", REASON, "--", ...command], "输入 内容\n第二行");

  expect(run.outcomes).toEqual([{ ok: true, exitCode: 7 }]);
  expect(run).toMatchObject({ code: 7, stdout: "target-out:输入 内容\n第二行", stderr: "target-err\n" });
  expect(sandbox.starts("sudo").map((start) => start.argv)).toEqual([["-A", "-k", "--", ...command]]);
  expect(sandbox.starts("target").map(({ argv, cwd }) => ({ argv, cwd }))).toEqual([
    { argv: TRICKY_ARGS, cwd: sandbox.workDir },
  ]);
  expect(sandbox.backend.opens).toEqual([{
    v: 1, type: "open", program: "sudo", argv: command, cwd: sandbox.workDir, reason: REASON, terminalId: "t42",
  }]);
  expect(sandbox.backend.claims.map((claim) => claim.prompt)).toEqual(["[sudo] 请输入密码: "]);
  expect(sandbox.events().filter((event) => event.event === "askpass")).toEqual([{
    event: "askpass", label: "attempt_1", code: 0, stdoutHex: Buffer.from(`${PASSWORD}\n`, "utf8").toString("hex"),
  }]);
  const launched = JSON.stringify([...sandbox.starts("sudo"), ...sandbox.starts("helper"), ...sandbox.starts("target")]
    .map(({ argv, env, askpass }) => ({ argv: argv.filter((arg) => !command.includes(arg)), env, askpass })));
  expect(PASSWORD_FRAGMENTS.filter((part) => `${run.stdout}${run.stderr}${launched}`.includes(part))).toEqual([]);
});

it("#1218 验收 2：辅助脚本和会话文件只有自己能用，令牌不进参数和环境变量，成功和被拒后目录都删掉", async () => {
  await Promise.all((["approve", "deny"] as const).map(async (kind) => {
    const sandbox = await createAskpassSandbox({
      password: PASSWORD,
      decide: () => (kind === "approve" ? { kind, password: PASSWORD } : { kind, reason: "rejected" }),
    });
    await sandbox.run("sudo", ["--reason", REASON, "--", ...sandbox.targetCommand()]);

    const token = sandbox.backend.tokens[0] ?? "";
    expect(token).toHaveLength(64);
    const askpass = sandbox.starts("sudo")[0]?.askpass;
    expect(askpass?.dirMode).toBe(0o700);
    const script = askpass?.files.find((file) => askpass.path.endsWith(`/${file.name}`));
    expect((script?.mode ?? 0) & 0o177).toBe(0o100);
    expect(askpass?.files.filter((file) => file.text.includes(token)).map((file) => file.mode)).toEqual([0o600]);
    const launches = [...sandbox.starts("sudo"), ...sandbox.starts("helper"), ...sandbox.starts("target")];
    expect(launches.map((start) => start.role)).toEqual(kind === "approve" ? ["sudo", "helper", "target"] : ["sudo", "helper"]);
    expect(launches.filter(({ argv, env }) => JSON.stringify({ argv, env }).includes(token))).toEqual([]);
    expect(existsSync(dirname(askpass?.path ?? "/"))).toBe(false);
  }));
});

it("#1218 验收 4、11：连跑两条各自登记、各自要密码；没有 HC_TERMINAL_ID 时登记 null 且照常执行；500 字用途可用", async () => {
  const sandbox = await createAskpassSandbox({
    password: PASSWORD, decide: () => ({ kind: "approve", password: PASSWORD }),
  });
  const args = ["--reason", "修".repeat(500), "--", ...sandbox.targetCommand()];
  const run = await (await sandbox.start("sudo", [args, args])).done;

  expect(run.outcomes).toEqual([{ ok: true, exitCode: 7 }, { ok: true, exitCode: 7 }]);
  expect(sandbox.backend.opens.map((open) => open.terminalId)).toEqual([null, null]);
  expect(new Set(sandbox.backend.tokens).size).toBe(2);
  expect(sandbox.backend.claims.map((claim) => claim.sessionToken)).toEqual(sandbox.backend.tokens);
});

it("#1218 验收 4：密码输错时 sudo 再问，同一次命令再登记一次；三次都错时原样带回 sudo 的退出码", async () => {
  const wrong = { kind: "approve", password: "输错的 密码" } as const;
  const [retried, exhausted] = await Promise.all([2, 4].map(async (correctFrom) => {
    const sandbox = await createAskpassSandbox({
      password: PASSWORD,
      decide: (claimNumber) => (claimNumber < correctFrom ? wrong : { kind: "approve", password: PASSWORD }),
    });
    const run = await sandbox.run("sudo", ["--reason", REASON, "--", ...sandbox.targetCommand()]);
    const token = sandbox.backend.tokens[0];
    return {
      outcomes: run.outcomes,
      opens: sandbox.backend.opens.length,
      claims: sandbox.backend.claims.filter((claim) => claim.sessionToken === token).length,
      targets: sandbox.starts("target").length,
    };
  }));
  expect(retried).toEqual({ outcomes: [{ ok: true, exitCode: 7 }], opens: 1, claims: 2, targets: 1 });
  expect(exhausted).toEqual({ outcomes: [{ ok: true, exitCode: 1 }], opens: 1, claims: 3, targets: 0 });
});

it("#1218 验收 7：套接字或目录别人能读写、或不属于当前用户时拒绝连接，也不启动 sudo", async () => {
  const cases = [
    { name: "socket_mode", uidOffset: 0, socketMode: 0o660, dirMode: 0o700 },
    { name: "dir_mode", uidOffset: 0, socketMode: 0o600, dirMode: 0o777 },
    { name: "other_owner", uidOffset: 1, socketMode: 0o600, dirMode: 0o700 },
  ];
  const seen = await Promise.all(cases.map(async ({ name, uidOffset, socketMode, dirMode }) => {
    const sandbox = await createAskpassSandbox({
      password: PASSWORD, uidOffset, decide: () => ({ kind: "approve", password: PASSWORD }),
    });
    await chmod(sandbox.socketPath, socketMode);
    await chmod(dirname(sandbox.socketPath), dirMode);
    const run = await sandbox.run("sudo", ["--reason", REASON, "--", ...sandbox.targetCommand()]);
    return {
      name, ok: run.outcomes[0]?.ok, connections: sandbox.backend.connectionCount(), launches: sandbox.starts("sudo").length,
    };
  }));
  expect(seen).toEqual(cases.map(({ name }) => ({ name, ok: false, connections: 0, launches: 0 })));
});
