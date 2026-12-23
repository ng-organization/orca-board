// 服务小文件拿得到认项目仓库的 projectResolver，而且就是后台自己在用的那一份。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ProjectIdSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { startServer } from "./index.ts";

const SERVICE_PARTS_MODULE_URL = pathToFileURL(join(import.meta.dirname, "service/service-parts.ts")).href;
const PART_SOURCE = `import { defineServicePart } from ${JSON.stringify(SERVICE_PARTS_MODULE_URL)};
export const part = defineServicePart({
  name: "repoLookup",
  create: ({ projectResolver }) => ({ service: { repoOf: (id) => projectResolver.lookupRemoteRepo(id) } }),
});
`;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

it("服务小文件用 projectResolver.lookupRemoteRepo 查得到项目的仓库", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-part-resolver-"));
  cleanups.push(() => { rmSync(rootDir, { recursive: true, force: true }); });
  const servicePartsDir = join(rootDir, "parts");
  mkdirSync(servicePartsDir);
  writeFileSync(join(servicePartsDir, "repo-lookup.part.ts"), PART_SOURCE, "utf8");
  const projectId = ProjectIdSchema.parse("repo:0123456789abcdef");

  const server = await startServer({
    configOptions: { env: { ORCA_HOME: join(rootDir, "home"), ORCA_PORT: "0" }, homeDir: rootDir },
    boardDistDir: "",
    servicePartsDir,
    herdrClient: createStubHerdrClient(),
    projectResolver: {
      resolveProject: () => Promise.reject(new Error("这条测试不该去认项目")),
      lookupRemoteRepo: (id) => Promise.resolve(id === projectId ? "github.com/example/demo" : null),
      clearCache: () => undefined,
    },
  });
  cleanups.push(() => server.stop());

  const service: unknown = Reflect.get(server.serviceParts, "repoLookup");
  const repoOf: unknown = Reflect.get(Object(service), "repoOf");
  if (typeof repoOf !== "function") throw new Error("小文件的服务没有建出来");
  expect(await Reflect.apply(repoOf, service, [projectId])).toBe("github.com/example/demo");
});
