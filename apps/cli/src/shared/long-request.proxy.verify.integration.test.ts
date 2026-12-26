// 验收打回的测试（#1958）：等合并这条请求换了发法，原来走代理的照样要走代理。
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const GROUP = "wg-1958-abc123";
const MERGED = {
  groupId: GROUP, prNumber: 42, prUrl: "https://github.com/acme/widgets/pull/42", repoSlug: "acme/widgets",
  headCommit: "1f0e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d", method: "merge_queue", status: "merged", enqueued: true,
  inboxSeq: 1, failedChecks: [], summary: "PR #42 merged",
};
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => { resolve(); });
  }));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("unexpected address");
  return `http://127.0.0.1:${String(addr.port)}`;
}

it("设了 NODE_USE_ENV_PROXY 时，等合并的请求跟原来的 fetch 一样走代理", async () => {
  const proxied: string[] = [];
  const proxy = await listen(createServer((req, res) => {
    proxied.push(req.url ?? "");
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(MERGED));
    });
  }));
  const direct = await listen(createServer((req, res) => { req.resume(); res.writeHead(500); res.end(); }));
  const client = JSON.stringify(new URL("./client.ts", import.meta.url).href);
  const contractUrl = JSON.stringify(import.meta.resolve("@orca-board/contract"));
  const script = `
    const { callContractProcedure } = await import(${client});
    const { contract, BearerTokenSchema } = await import(${contractUrl});
    const result = await callContractProcedure(
      { router: contract, apiBaseUrl: ${JSON.stringify(`${direct}/api`)}, token: BearerTokenSchema.parse("t".repeat(43)) },
      ["workGroups", "merge"], { groupId: ${JSON.stringify(GROUP)}, pr: 42, wait: true });
    process.stdout.write(String(result.ok));
  `;
  const stdout = await new Promise<string>((resolve) => {
    execFile(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      env: { PATH: "/usr/bin:/bin", NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, NO_PROXY: "" },
      timeout: 4_000,
    }, (err, out) => { resolve(err === null ? out : err.message); });
  });
  expect.soft(proxied).toEqual([`${direct}/api/work-groups/${GROUP}/merge`]);
  expect.soft(stdout).toBe("true");
});
