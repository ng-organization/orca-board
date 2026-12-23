// 服务小文件拿得到认项目仓库的 projectResolver 和读 GitHub 的 githubCli，而且都是后台自己在用的那一份。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ProjectIdSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createStubHerdrClient } from "./device-pairing-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "./index.ts";

const SERVICE_PARTS_MODULE_URL = pathToFileURL(join(import.meta.dirname, "service/service-parts.ts")).href;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** 起一个只放了一份服务小文件的后台；`create` 是小文件里建服务的那个函数的源码。 */
async function bootWithPart(create: string, options: StartServerOptions): Promise<RunningServer> {
  const rootDir = mkdtempSync(join(tmpdir(), "orca-part-deps-"));
  cleanups.push(() => { rmSync(rootDir, { recursive: true, force: true }); });
  const servicePartsDir = join(rootDir, "parts");
  mkdirSync(servicePartsDir);
  writeFileSync(
    join(servicePartsDir, "probe.part.ts"),
    `import { defineServicePart } from ${JSON.stringify(SERVICE_PARTS_MODULE_URL)};\nexport const part = defineServicePart({ name: "probe", create: ${create} });\n`,
    "utf8",
  );
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: join(rootDir, "home"), ORCA_PORT: "0" }, homeDir: rootDir },
    boardDistDir: "", servicePartsDir, herdrClient: createStubHerdrClient(), ...options,
  });
  cleanups.push(() => server.stop());
  return server;
}

async function callProbe(server: RunningServer, method: string, ...args: readonly unknown[]): Promise<unknown> {
  const service: unknown = Reflect.get(server.serviceParts, "probe");
  const fn: unknown = Reflect.get(Object(service), method);
  if (typeof fn !== "function") throw new Error("小文件的服务没有建出来");
  const result: unknown = await Reflect.apply(fn, service, args);
  return result;
}

it("服务小文件用 projectResolver.lookupRemoteRepo 查得到项目的仓库", async () => {
  const projectId = ProjectIdSchema.parse("repo:0123456789abcdef");
  const server = await bootWithPart("({ projectResolver }) => ({ service: { repoOf: (id) => projectResolver.lookupRemoteRepo(id) } })", {
    projectResolver: {
      resolveProject: () => Promise.reject(new Error("这条测试不该去认项目")),
      lookupRemoteRepo: (id) => Promise.resolve(id === projectId ? "github.com/example/demo" : null),
      clearCache: () => undefined,
    },
  });

  expect(await callProbe(server, "repoOf", projectId)).toBe("github.com/example/demo");
});

it("服务小文件用 githubCli 读 GitHub，读的是后台唯一建的那一份；停后台时先关小文件，再关它，只关一次", async () => {
  const events: string[] = [];
  const read = (call: string) => {
    events.push(call);
    return Promise.resolve({ ok: true, data: call } as const);
  };
  const server = await bootWithPart(
    `({ githubCli }) => ({
      service: { json: () => githubCli.readJson("example/demo", ["pr", "list"]), api: () => githubCli.readApi("example/demo", "pulls") },
      close: async () => { await githubCli.readApi("example/demo", "part-closing"); },
    })`,
    {
      createGithubCliAdapter: () => {
        events.push("create");
        return {
          readJson: (remote, args) => read(`json ${remote} ${args.join(" ")}`),
          readApi: (remote, path) => read(`api ${remote} ${path}`),
          dispose: () => { events.push("dispose"); },
        };
      },
    },
  );

  expect(await callProbe(server, "json")).toEqual({ ok: true, data: "json example/demo pr list" });
  expect(await callProbe(server, "api")).toEqual({ ok: true, data: "api example/demo pulls" });
  await server.stop();

  expect(events).toEqual(["create", "json example/demo pr list", "api example/demo pulls", "api example/demo part-closing", "dispose"]);
});
