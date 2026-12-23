// #184 验收预写：ORCA_TOKEN / ORCA_TOKEN_FILE 只有空格时，命令工具不能往下退到
// ORCA_OWNER_TOKEN 或交办人凭证文件，要直接报 UNAUTHORIZED。
// 只测外面看得到的行为：resolveCliCredential 的返回值，以及经注入的 readFileOutcome 读过哪些路径。
// 第 2 条后一半「变量是真正的空串怎么算」由实现方比过仓库现有约定后自选，并在 PR 里写明、自带测试钉住；
// 这里不预先钉死。第 3 条（现有测试全过、条数不减、CI 全绿）看现有测试和 CI，不在这里另写。
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCliCredential, type CredentialResolutionResult } from "./credentials.ts";
import type { ReadFileOutcome } from "../shared/fs-defaults.ts";

const OWNER_TOKEN_PATH = "/orca-acceptance-184/config/owner-credential.json";
const ROLE_TOKEN_FILE_PATH = "/orca-acceptance-184/role/staged-role-credential.json";

const OWNER_FILE_TOKEN = "fake-owner-file-token-for-acceptance-test-only";
const OWNER_ENV_TOKEN = "fake-owner-env-token-for-acceptance-test-only";
const ROLE_FILE_TOKEN = "fake-role-file-token-for-acceptance-test-only";

const OWNER_FILE_JSON = JSON.stringify({ token: OWNER_FILE_TOKEN });
const ROLE_FILE_JSON = JSON.stringify({
  token: ROLE_FILE_TOKEN,
  backendUrl: "http://127.0.0.1:49184/api",
  contractVersion: "1.0.0",
  isWorkerRole: true,
});

function isOwnerCredentialPath(filePath: string): boolean {
  return resolve(filePath) === resolve(OWNER_TOKEN_PATH);
}

// 假的读文件函数：交办人凭证文件和角色凭证文件都能读到能用的内容，其他路径一律不存在。
// 记下每次读的路径，用来判断交办人凭证文件有没有被读过。
function recordingReader(): {
  readonly reads: string[];
  readonly readFileOutcome: (filePath: string) => Promise<ReadFileOutcome>;
} {
  const reads: string[] = [];
  const readFileOutcome = (filePath: string): Promise<ReadFileOutcome> => {
    reads.push(filePath);
    if (isOwnerCredentialPath(filePath)) {
      return Promise.resolve({ ok: true, text: OWNER_FILE_JSON });
    }
    if (resolve(filePath) === resolve(ROLE_TOKEN_FILE_PATH)) {
      return Promise.resolve({ ok: true, text: ROLE_FILE_JSON });
    }
    return Promise.resolve({ ok: false, kind: "not_found", code: "ENOENT" });
  };
  return { reads, readFileOutcome };
}

function observe(result: CredentialResolutionResult, reads: readonly string[]) {
  const serialized = JSON.stringify(result);
  return {
    ok: result.ok,
    errorCode: result.ok ? null : result.failure.envelope.error.code,
    ownerCredentialFileReads: reads.filter(isOwnerCredentialPath).length,
    usedOwnerEnvToken: serialized.includes(OWNER_ENV_TOKEN),
    usedOwnerFileToken: serialized.includes(OWNER_FILE_TOKEN),
  };
}

const REJECTED_WITHOUT_FALLBACK = {
  ok: false,
  errorCode: "UNAUTHORIZED",
  ownerCredentialFileReads: 0,
  usedOwnerEnvToken: false,
  usedOwnerFileToken: false,
} as const;

const BLANK_VALUES = [
  { label: "one space", value: " " },
  { label: "several spaces", value: "   " },
] as const;

const FALLBACK_SETUPS = [
  { label: "usable ORCA_OWNER_TOKEN and usable owner credential file", ownerEnv: true },
  { label: "usable owner credential file only", ownerEnv: false },
] as const;

const BLANK_ROLE_CASES = (["ORCA_TOKEN", "ORCA_TOKEN_FILE"] as const).flatMap((variable) =>
  BLANK_VALUES.flatMap((blank) =>
    FALLBACK_SETUPS.map((setup) => ({
      variable,
      blankLabel: blank.label,
      value: blank.value,
      setupLabel: setup.label,
      ownerEnv: setup.ownerEnv,
    })),
  ),
);

describe("criterion 1: whitespace-only ORCA_TOKEN / ORCA_TOKEN_FILE fails UNAUTHORIZED without falling back to owner credentials", () => {
  it.each(BLANK_ROLE_CASES)(
    "criterion 1: $variable set to $blankLabel with $setupLabel -> UNAUTHORIZED, owner credential file never read, ORCA_OWNER_TOKEN not used",
    async ({ variable, value, ownerEnv }) => {
      const { reads, readFileOutcome } = recordingReader();
      const env: Record<string, string> = {
        [variable]: value,
        ...(ownerEnv ? { ORCA_OWNER_TOKEN: OWNER_ENV_TOKEN } : {}),
      };

      const result = await resolveCliCredential({
        env,
        ownerTokenPath: OWNER_TOKEN_PATH,
        readFileOutcome,
      });

      expect(observe(result, reads)).toEqual(REJECTED_WITHOUT_FALLBACK);
    },
  );
});

describe("criterion 2 (unset half, regression guard that already passes before the fix): unset role variables still fall through", () => {
  it("criterion 2: ORCA_TOKEN and ORCA_TOKEN_FILE both unset with usable ORCA_OWNER_TOKEN -> uses ORCA_OWNER_TOKEN", async () => {
    const { readFileOutcome } = recordingReader();

    const result = await resolveCliCredential({
      env: { ORCA_OWNER_TOKEN: OWNER_ENV_TOKEN },
      ownerTokenPath: OWNER_TOKEN_PATH,
      readFileOutcome,
    });

    expect(result).toEqual({ ok: true, token: OWNER_ENV_TOKEN, source: "env" });
  });

  it("criterion 2: ORCA_TOKEN, ORCA_TOKEN_FILE and ORCA_OWNER_TOKEN all unset -> reads the owner credential file", async () => {
    const { reads, readFileOutcome } = recordingReader();

    const result = await resolveCliCredential({
      env: {},
      ownerTokenPath: OWNER_TOKEN_PATH,
      readFileOutcome,
    });

    expect(result).toEqual({ ok: true, token: OWNER_FILE_TOKEN, source: "owner_file" });
    expect(reads.filter(isOwnerCredentialPath).length).toBeGreaterThan(0);
  });

  it("criterion 2: ORCA_TOKEN unset with usable ORCA_TOKEN_FILE -> uses the role credential file", async () => {
    const { reads, readFileOutcome } = recordingReader();

    const result = await resolveCliCredential({
      env: { ORCA_TOKEN_FILE: ROLE_TOKEN_FILE_PATH, ORCA_OWNER_TOKEN: OWNER_ENV_TOKEN },
      ownerTokenPath: OWNER_TOKEN_PATH,
      readFileOutcome,
    });

    expect(result).toEqual({
      ok: true,
      token: ROLE_FILE_TOKEN,
      source: "token_file",
      backendUrl: "http://127.0.0.1:49184/api",
    });
    expect(reads.filter(isOwnerCredentialPath)).toEqual([]);
  });
});
