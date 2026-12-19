import { parseJson, type TailscaleHostStatus } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { createTailscaleHttpFixture, type TailscaleHttpFixture } from "../testing/http-app-tailscale-test-fixture.ts";

// #818 acceptance AC5: with no cached host and the Tailscale host status still "pending", a well-formed
// non-loopback domain Host gets a retryable 503 instead of 403; malformed Hosts, or any non-pending status, stay 403.

const PATHS = ["/", "/api/agents"] as const;
const WELL_FORMED_HOSTS = [
  "m1.tailnet.example",
  "m1.tailnet.example:443",
  "M1.Tailnet.Example:8443",
  ["node-a", "tail-1234", "ts", "net"].join("."),
] as const;
const MALFORMED_HOSTS = ["m1.tailnet.example:0", "192.0.2.1", [100, 64, 0, 1].join(".")] as const;
const NON_PENDING_STATUSES: readonly TailscaleHostStatus[] = [
  { status: "ready" },
  { status: "unavailable", reason: "not_installed" },
  { status: "unavailable", reason: "not_running" },
  { status: "unavailable", reason: "exec_error" },
];

const ErrorBodySchema = z.looseObject({
  code: z.string().optional(),
  retryable: z.boolean().optional(),
  data: z.looseObject({ retryable: z.boolean().optional() }).optional(),
});

const fixtures: TailscaleHttpFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()?.close();
});

async function startFixture(getTailscaleHostStatus?: () => TailscaleHostStatus): Promise<TailscaleHttpFixture> {
  const fixture = await createTailscaleHttpFixture({
    getAllowedHosts: () => new Set<string>(),
    ...(getTailscaleHostStatus !== undefined ? { getTailscaleHostStatus } : {}),
  });
  fixtures.push(fixture);
  return fixture;
}

/** One line per request: "<host> <path> -> <status> retry-after=<v> code=<v> retryable=<v>". */
async function describeReplies(fixture: TailscaleHttpFixture, hosts: readonly string[]): Promise<readonly string[]> {
  const lines: string[] = [];
  for (const host of hosts) {
    for (const path of PATHS) {
      const res = await fixture.request(host, path);
      const body = parseJson(await res.text(), ErrorBodySchema);
      const retryable = body.retryable ?? body.data?.retryable;
      lines.push(`${host} ${path} -> ${String(res.status)} retry-after=${res.headers.get("retry-after") ?? "none"} code=${body.code ?? "none"} retryable=${String(retryable)}`);
    }
  }
  return lines;
}

const expectedLines = (hosts: readonly string[], reply: string): readonly string[] =>
  hosts.flatMap((host) => PATHS.map((path) => `${host} ${path} -> ${reply}`));

it("AC5：无缓存且 getTailscaleHostStatus() 为 pending 时，合法形态的非 loopback 域名 Host 访问 / 与 /api/agents 回 503、retry-after: 1、code BACKEND_UNAVAILABLE、retryable true", async () => {
  const fixture = await startFixture(() => ({ status: "pending" }));
  expect(await describeReplies(fixture, WELL_FORMED_HOSTS)).toEqual(
    expectedLines(WELL_FORMED_HOSTS, "503 retry-after=1 code=BACKEND_UNAVAILABLE retryable=true"),
  );
});

it("AC5：pending 期间明显非法的 Host（端口 :0、纯 IPv4）仍回 403", async () => {
  const fixture = await startFixture(() => ({ status: "pending" }));
  const statuses = [];
  for (const host of MALFORMED_HOSTS) statuses.push(`${host} -> ${await fixture.shellAndApiStatus(host)}`);
  expect(statuses).toEqual(MALFORMED_HOSTS.map((host) => `${host} -> 403/403`));
});

it("AC5：脱离 pending（ready / unavailable）后，未在允许列表的合法域名 Host 回 403；同一 app 状态从 pending 切走后立即改回 403", async () => {
  let hostStatus: TailscaleHostStatus = { status: "pending" };
  const fixture = await startFixture(() => hostStatus);
  expect(await fixture.shellAndApiStatus("m1.tailnet.example"), "pending 时").toBe("503/503");
  const seen: string[] = [];
  for (const next of NON_PENDING_STATUSES) {
    hostStatus = next;
    for (const host of WELL_FORMED_HOSTS) seen.push(`${JSON.stringify(next)} ${host} -> ${await fixture.shellAndApiStatus(host)}`);
  }
  expect(seen).toEqual(NON_PENDING_STATUSES.flatMap((next) => WELL_FORMED_HOSTS.map((host) => `${JSON.stringify(next)} ${host} -> 403/403`)));
});

it("AC5：未提供 getTailscaleHostStatus 回调时，未在允许列表的合法域名 Host 仍严格回 403", async () => {
  const fixture = await startFixture();
  const statuses = [];
  for (const host of WELL_FORMED_HOSTS) statuses.push(`${host} -> ${await fixture.shellAndApiStatus(host)}`);
  expect(statuses).toEqual(WELL_FORMED_HOSTS.map((host) => `${host} -> 403/403`));
});
