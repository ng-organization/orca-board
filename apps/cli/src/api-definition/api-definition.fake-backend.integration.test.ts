// 验收测试：命令行测试用的假后台，对契约里有、它没写处理函数的接口，一律回「后台不可用」（BACKEND_UNAVAILABLE）。
// 「以后加接口不用改假后台」在临时目录里测：放一份契约包和假后台的副本，只多放一份接口小文件，假后台一字不改。
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AUTHORIZATION_HEADER, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { TEST_OWNER_TOKEN, startFakeContractBackend, type FakeBackendHandle } from "../testing/fake-backend.integration-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const FAKE_BACKEND_FILE = "apps/cli/src/testing/fake-backend.integration-helper.ts";
const CONTRACT_PART_SOURCE = `import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
export const part = defineContractPart({
  contract: {
    workGroups: {
      cliProbe: defineProcedure({
        method: "GET", path: "/work-groups/cli-probe", summary: "Probe", description: "Probe", tags: ["work-groups"],
        access: { auth: "bearer", allowedIdentities: ["owner"] }, cli: { exposeToAiCli: false },
      }).output(z.strictObject({ ok: z.boolean() })),
    },
  },
});
`;
const UNAVAILABLE = {
  status: 503,
  body: { code: "BACKEND_UNAVAILABLE", data: { params: {}, retryable: true, aiHint: "retry_with_backoff" } },
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function get(backend: FakeBackendHandle, path: string): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await fetch(`${backend.apiBaseUrl}${path}`, {
    headers: { [AUTHORIZATION_HEADER]: `Bearer ${TEST_OWNER_TOKEN}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  const text = await res.text();
  // 没有这条路由时假后台回的是纯文字，不是 JSON。
  return { status: res.status, body: res.headers.get("content-type")?.includes("json") === true ? parseJson(text, z.unknown()) : text };
}

/** 副本：契约包（多一份接口小文件）和假后台，第三方依赖链接到仓库装好的那份。返回副本里的 startFakeContractBackend。 */
async function loadCopiedFakeBackend(): Promise<typeof startFakeContractBackend> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orca-fake-backend-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await cp(join(REPO_ROOT, "packages/contract"), join(root, "packages/contract"), {
    recursive: true, filter: (source) => !/\/node_modules$|\.test\.ts$|\.part\.ts$/u.test(source.slice(REPO_ROOT.length)),
  });
  await symlink(join(REPO_ROOT, "packages/contract/node_modules"), join(root, "packages/contract/node_modules"));
  await cp(join(REPO_ROOT, FAKE_BACKEND_FILE), join(root, FAKE_BACKEND_FILE));
  await mkdir(join(root, "apps/cli/node_modules/@orca-board"), { recursive: true });
  await symlink(join(REPO_ROOT, "apps/cli/node_modules/@orpc"), join(root, "apps/cli/node_modules/@orpc"));
  await symlink(join(root, "packages/contract"), join(root, "apps/cli/node_modules/@orca-board/contract"));
  await writeFile(join(root, "packages/contract/src/work-groups/cli-probe.part.ts"), CONTRACT_PART_SOURCE, "utf8");
  const loaded: unknown = await import(join(root, FAKE_BACKEND_FILE));
  const start: unknown = typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, "startFakeContractBackend") : undefined;
  return z.custom<typeof startFakeContractBackend>((value) => typeof value === "function").parse(start);
}

it("第 6 条：契约里有、假后台没写处理函数的接口回 BACKEND_UNAVAILABLE；写了的照旧", async () => {
  const backend = await startFakeContractBackend();
  cleanups.push(() => backend.close());

  expect(await get(backend, "/board/settings")).toMatchObject(UNAVAILABLE);
  expect(await get(backend, "/ci")).toMatchObject(UNAVAILABLE);
  expect(await get(backend, "/work-groups")).toEqual({ status: 200, body: { workGroups: [] } });
  expect((await get(backend, "/agents")).status).toBe(200);
});

it("第 6 条：多一份接口小文件，假后台一字不改，新接口就回 BACKEND_UNAVAILABLE，同一组里写了的照旧", async () => {
  const start = await loadCopiedFakeBackend();
  const backend = await start();
  cleanups.push(() => backend.close());

  expect(await get(backend, "/work-groups/cli-probe")).toMatchObject(UNAVAILABLE);
  expect(await get(backend, "/work-groups")).toEqual({ status: 200, body: { workGroups: [] } });
});
