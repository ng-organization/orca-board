import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const SRC_DIR_URL = pathToFileURL(`${import.meta.dirname}/../`).href;
const ORCHESTRATION_CONFIG_URL = new URL("config/orchestration-config.ts", SRC_DIR_URL).href;
const INSTALL_RECEIPT_URL = new URL("release/install-receipt.ts", SRC_DIR_URL).href;
const PACKAGE_ENTRY_URL = new URL("index.ts", SRC_DIR_URL).href;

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
(async () => {
  const mod = await import(workerData.url);
  let detail = null;
  if (workerData.action === "role-ids") {
    detail = mod.resolveEffectiveOrchestrationRoleIds().size;
  } else if (workerData.action === "receipt-path") {
    detail = typeof mod.resolveInstallReceiptPath;
  } else if (workerData.action === "control-contract") {
    const contractMod = await import("@orca-board/contract");
    detail = typeof contractMod.parseJson;
  }
  parentPort.postMessage({ loaded: [...loaded], detail });
})().catch((err) => {
  parentPort.postMessage({ error: err instanceof Error ? err.message : String(err) });
});
`;

const ReportSchema = z.object({
  loaded: z.array(z.string()),
  detail: z.union([z.number(), z.string(), z.null()]),
});

async function importInWorker(
  url: string,
  action: "role-ids" | "receipt-path" | "control-contract",
): Promise<z.infer<typeof ReportSchema>> {
  const worker = new Worker(WORKER_SCRIPT, {
    eval: true,
    execArgv: [],
    workerData: { url, action },
  });
  try {
    const [message] = z.tuple([z.unknown()]).parse(await once(worker, "message"));
    return ReportSchema.parse(message);
  } finally {
    await worker.terminate();
  }
}

function findContractOrZod(loaded: readonly string[]): readonly string[] {
  return loaded.filter(
    (url) =>
      url.includes("/packages/contract/") ||
      url.includes("/@orca-board/contract/") ||
      url.includes("/node_modules/zod/") ||
      /\/zod\/[^/]+\//u.test(url),
  );
}

describe("no eager @orca-board/contract or zod load", () => {
  it("control: detects @orca-board/contract and zod when imported", async () => {
    const report = await importInWorker(PACKAGE_ENTRY_URL, "control-contract");
    expect(report.detail).toBe("function");
    const hits = findContractOrZod(report.loaded);
    expect(hits.some((url) => url.includes("/packages/contract/"))).toBe(true);
    expect(hits.some((url) => url.includes("/zod/"))).toBe(true);
  });

  it("orchestration-config and resolveEffectiveOrchestrationRoleIds do not load @orca-board/contract or zod", async () => {
    const report = await importInWorker(ORCHESTRATION_CONFIG_URL, "role-ids");
    expect(report.loaded).toContain(ORCHESTRATION_CONFIG_URL);
    expect(report.detail).toBeGreaterThan(0);
    expect(findContractOrZod(report.loaded)).toEqual([]);
  });

  it("install-receipt does not load @orca-board/contract or zod on import", async () => {
    const report = await importInWorker(INSTALL_RECEIPT_URL, "receipt-path");
    expect(report.loaded).toContain(INSTALL_RECEIPT_URL);
    expect(report.detail).toBe("function");
    expect(findContractOrZod(report.loaded)).toEqual([]);
  });
});
