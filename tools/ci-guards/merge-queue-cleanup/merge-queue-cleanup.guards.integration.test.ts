// #1104 第 1 轮审查补充：验证 workflow_dispatch 在非默认分支上不执行清理，
// 以及单条取消请求遭遇真实网络断连时 CLI 继续取消其余僵尸运行并以非 0 退出。
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { evaluateExpression, isTruthy } from "../../workflows/merge-queue-expression.acceptance.integration-helper.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const WORKFLOW_PATH = ".github/workflows/merge-queue-cancel-stale.yml";
const CLI_PATH = "tools/ci-guards/merge-queue-cleanup/cancel-stale-runs.ts";

const WorkflowJobsSchema = z.object({
  jobs: z.record(z.string(), z.object({ if: z.string().optional() })),
});

function evalJobIf(expr: string | undefined, ref: string, defaultBranch: string): boolean {
  if (expr === undefined) return true;
  const ctx = {
    github: {
      event_name: "workflow_dispatch",
      ref,
      event: { repository: { default_branch: defaultBranch } },
    },
  };
  return isTruthy(evaluateExpression(expr, ctx));
}

it("workflow_dispatch 在默认分支执行、在非默认分支不执行", () => {
  const wf = WorkflowJobsSchema.parse(parseYaml(readFileSync(join(REPO_ROOT, WORKFLOW_PATH), "utf8")));
  const jobIf = wf.jobs["cancel-stale"]?.if;
  expect(jobIf).toBeDefined();
  expect(evalJobIf(jobIf, "refs/heads/main", "main")).toBe(true);
  expect(evalJobIf(jobIf, "refs/heads/feature/evil", "main")).toBe(false);
  expect(evalJobIf(jobIf, "refs/tags/v1.0.0", "main")).toBe(false);
});

function handleDisconnectRequest(
  req: IncomingMessage,
  res: ServerResponse,
  cancelled: number[],
): void {
  const url = req.url ?? "/";
  if (req.method === "POST" && url === "/graphql") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { repository: { mergeQueue: { entries: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }));
    return;
  }
  if (req.method === "GET" && url.startsWith("/repos/")) {
    const runs = url.includes("status=in_progress")
      ? [
          { id: 801, event: "merge_group", status: "in_progress", head_branch: "gh-readonly-queue/main/pr-1-a", head_sha: "a".repeat(40), created_at: "2026-12-21T08:00:00Z" },
          { id: 802, event: "merge_group", status: "in_progress", head_branch: "gh-readonly-queue/main/pr-2-b", head_sha: "b".repeat(40), created_at: "2026-12-21T08:00:00Z" },
        ]
      : [];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ workflow_runs: runs }));
    return;
  }
  const match = /^\/repos\/example-org\/orca-board\/actions\/runs\/(\d+)\/cancel$/u.exec(url);
  if (req.method === "POST" && match?.[1] !== undefined) {
    const id = Number(match[1]);
    cancelled.push(id);
    if (id === 801) {
      req.socket.destroy();
      return;
    }
    res.writeHead(202, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  res.writeHead(404);
  res.end();
}

it("单条取消中途网络断连时 CLI 继续取消其余僵尸运行、打印摘要并以非 0 退出", async () => {
  const cancelled: number[] = [];
  const server = createServer((req, res) => {
    handleDisconnectRequest(req, res, cancelled);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  try {
    const addr = server.address();
    if (addr === null || typeof addr === "string") throw new Error("未拿到端口");
    const apiBase = `http://127.0.0.1:${String(addr.port)}`;
    const result = await new Promise<{ readonly code: number | null; readonly output: string }>((resolveRun, rejectRun) => {
      const child = spawn(
        process.execPath,
        [CLI_PATH, "--repo", "example-org/orca-board", "--api-base", apiBase, "--grace-seconds", "0"],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", GITHUB_TOKEN: "fake-token" },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 4_000,
          killSignal: "SIGKILL",
        },
      );
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.stderr.on("data", (c: Buffer) => chunks.push(c));
      child.on("error", rejectRun);
      child.on("close", (code) => {
        resolveRun({ code, output: Buffer.concat(chunks).toString("utf8") });
      });
    });
    expect(cancelled).toEqual([801, 802]);
    expect(result.output).toContain("run 801");
    expect(result.output).toContain("802");
    expect(result.output).toContain("活跃 SHA 数：0");
    expect(result.code).not.toBe(0);
    expect(result.code).not.toBeNull();
  } finally {
    await new Promise<void>((resolveClose) => {
      server.closeAllConnections();
      server.close(() => {
        resolveClose();
      });
    });
  }
});
