// createServicePartsRunner 把 githubCli 原样交给服务小文件，不另造一份。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { createServicePartsRunner, type ServicePartDeps, type ServicePartSources } from "./service-parts.ts";

const SERVICE_PARTS_MODULE_URL = pathToFileURL(join(import.meta.dirname, "service-parts.ts")).href;

/** 只放一份把 deps 原样当成服务交出来的小文件，返回它拿到的 deps。 */
async function depsGivenToPart(sources: Pick<ServicePartSources, "githubCli">): Promise<object> {
  const servicePartsDir = mkdtempSync(join(tmpdir(), "orca-service-parts-unit-"));
  onTestFinished(() => { rmSync(servicePartsDir, { recursive: true, force: true }); });
  writeFileSync(
    join(servicePartsDir, "probe.part.ts"),
    `import { defineServicePart } from ${JSON.stringify(SERVICE_PARTS_MODULE_URL)};\nexport const part = defineServicePart({ name: "probe", create: (deps) => ({ service: deps }) });\n`,
    "utf8",
  );
  const runner = createServicePartsRunner(z.custom<ServicePartSources>().parse(sources), { servicePartsDir });
  await runner.startAround(() => Promise.resolve());
  return z.custom<object>((value) => typeof value === "object" && value !== null).parse(Reflect.get(runner.services, "probe"));
}

it("收到的 githubCli 就是小文件拿到的那一份", async () => {
  const githubCli: ServicePartDeps["githubCli"] = {
    readJson: () => Promise.resolve({ ok: true, data: "json" }), readApi: () => Promise.resolve({ ok: true, data: "api" }),
  };

  expect(Reflect.get(await depsGivenToPart({ githubCli }), "githubCli")).toBe(githubCli);
});
