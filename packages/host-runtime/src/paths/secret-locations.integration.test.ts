import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { z } from "zod";

// 判命令的钩子每条命令都要起一次，只引名单这一份（#1449）。在单独的线程里记下它牵出来的每个模块，只看模块，不看时间。
const PATHS_DIR_URL = pathToFileURL(`${import.meta.dirname}/`).href;
const LIST_URL = new URL("secret-locations.ts", PATHS_DIR_URL).href;
const PACKAGE_ENTRY_URL = new URL("../index.ts", PATHS_DIR_URL).href;

const WORKER_SCRIPT = `
const { registerHooks } = require("node:module");
const { parentPort, workerData } = require("node:worker_threads");
const loaded = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    loaded.add(result.url);
    return result;
  },
});
import(workerData).then((mod) => {
  parentPort.postMessage({ loaded: [...loaded], count: mod.SECRET_LOCATIONS.length });
});
`;

const ReportSchema = z.object({ loaded: z.array(z.string()), count: z.number() });

async function importInWorker(url: string): Promise<z.infer<typeof ReportSchema>> {
  const worker = new Worker(WORKER_SCRIPT, { eval: true, execArgv: [], workerData: url });
  try {
    return z.tuple([ReportSchema]).parse(await once(worker, "message"))[0];
  } finally {
    await worker.terminate();
  }
}

function outsiders(loaded: readonly string[]): readonly string[] {
  return loaded.filter((url) => !url.startsWith("node:") && !url.startsWith(PATHS_DIR_URL));
}

describe("密钥位置名单单独引时牵出来的模块（#1449）", () => {
  it("对照：引包总入口看得见 smol-toml（证明记得下外面的包）", async () => {
    const found = outsiders((await importInWorker(PACKAGE_ENTRY_URL)).loaded).join("\n");
    expect(found).toContain("/smol-toml/");
  });

  it("只引名单，只牵出 node: 内置和 paths/ 下的几份", async () => {
    const report = await importInWorker(LIST_URL);
    expect(report.loaded).toContain(LIST_URL);
    expect(report.count).toBeGreaterThan(0);
    expect(outsiders(report.loaded)).toEqual([]);
  });
});
