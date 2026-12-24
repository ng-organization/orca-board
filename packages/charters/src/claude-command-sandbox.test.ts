// 带例外的密钥（`.env.*` 里的样例照旧能读）走 `filesystem.denyRead`；没给就一个字不多。
import { describe, expect, it } from "vitest";
import { buildClaudeCommandSandboxSettings } from "./claude-command-sandbox.ts";

const INPUT = {
  cwd: "/srv/review", gitCommonDir: "/srv/repo/.git", roleDirPath: "/tmp/orca-role.a", outputDirPath: "/tmp/orca-out.a",
  remoteHosts: [], credentialFiles: ["/**/.env"],
};
const EXCEPTED = { denyRead: ["/**/.env.*"], allowRead: ["/**/.env.example"] };

describe("带例外的密钥", () => {
  it("进 filesystem 的不许读和放开，别的项不变", () => {
    const without = buildClaudeCommandSandboxSettings(INPUT).sandbox;
    const withExcepted = buildClaudeCommandSandboxSettings({ ...INPUT, exceptedSecrets: EXCEPTED }).sandbox;
    expect({ ...withExcepted, filesystem: null }).toEqual({ ...without, filesystem: null });
    expect(withExcepted["filesystem"]).toMatchObject(EXCEPTED);
    expect(JSON.stringify(without)).not.toMatch(/denyRead|allowRead/u);
  });
});
