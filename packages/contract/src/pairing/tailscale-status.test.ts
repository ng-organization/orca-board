import { expect, it } from "vitest";
import {
  classifyTailscaleExecResult,
  isAllowedRequestHostHeader,
  isWellFormedNonLoopbackDomainHostHeader,
  normalizeTailscaleDnsName,
  parseTailscaleRunningStatus,
  redactTailscaleDomains,
} from "./tailscale-status.ts";

it("normalizes DNS names by stripping trailing dots and lowercasing while rejecting IPs and invalid characters", () => {
  expect(normalizeTailscaleDnsName("m1.tailnet.example.")).toBe("m1.tailnet.example");
  expect(normalizeTailscaleDnsName("  M1.Tailnet.Example...  ")).toBe("m1.tailnet.example");
  expect(normalizeTailscaleDnsName("box.custom-domain.internal")).toBe("box.custom-domain.internal");
  expect(normalizeTailscaleDnsName(undefined)).toBeNull();
  expect(normalizeTailscaleDnsName("   ")).toBeNull();
  expect(normalizeTailscaleDnsName("...")).toBeNull();
  expect(normalizeTailscaleDnsName("192.0.2.1")).toBeNull();
  expect(normalizeTailscaleDnsName([100, 64, 0, 1].join("."))).toBeNull();
  expect(normalizeTailscaleDnsName("[fd7a:115c:a1e0::1]")).toBeNull();
  expect(normalizeTailscaleDnsName("m1.tailnet.example:443")).toBeNull();
});

it("classifies exec outcomes and parses tailscale status --json only when BackendState is Running", () => {
  expect(classifyTailscaleExecResult(null, '{"ok":true}', "")).toEqual({
    ok: true,
    stdout: '{"ok":true}',
  });
  const enoent = Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
  expect(classifyTailscaleExecResult(enoent, "", "")).toEqual({
    ok: false,
    kind: "not_installed",
  });
  expect(classifyTailscaleExecResult(new Error("killed"), "", "  timed out  ")).toEqual({
    ok: false,
    kind: "failed",
    detail: "timed out",
  });

  expect(parseTailscaleRunningStatus({ ok: false, kind: "not_installed" })).toEqual({
    ok: false,
    kind: "not_installed",
  });
  expect(parseTailscaleRunningStatus({ ok: true, stdout: "{bad" }).ok).toBe(false);

  const loggedOut = parseTailscaleRunningStatus({
    ok: true,
    stdout: JSON.stringify({
      BackendState: "NeedsLogin",
      Self: { DNSName: "m1.tailnet.example." },
    }),
  });
  expect(loggedOut).toEqual({
    ok: false,
    kind: "not_running",
    state: "NeedsLogin",
    dnsName: "m1.tailnet.example",
  });

  const running = parseTailscaleRunningStatus({
    ok: true,
    stdout: JSON.stringify({
      BackendState: "Running",
      Self: { DNSName: "M1.Tailnet.Example." },
    }),
  });
  expect(running.ok).toBe(true);
  expect(running.ok ? running.dnsName : null).toBe("m1.tailnet.example");
});

it("validates Host headers against loopback and normalized allowed DNS names with or without port", () => {
  const allowed = new Set(["m1.tailnet.example"]);
  expect(isAllowedRequestHostHeader(undefined, allowed)).toBe(true);
  expect(isAllowedRequestHostHeader("127.0.0.1:47821", new Set())).toBe(true);
  expect(isAllowedRequestHostHeader("localhost:47821", new Set())).toBe(true);
  expect(isAllowedRequestHostHeader("m1.tailnet.example", allowed)).toBe(true);
  expect(isAllowedRequestHostHeader("m1.tailnet.example:443", allowed)).toBe(true);
  expect(isAllowedRequestHostHeader("M1.Tailnet.Example:8443", allowed)).toBe(true);

  expect(isAllowedRequestHostHeader("m2.tailnet.example", allowed)).toBe(false);
  expect(isAllowedRequestHostHeader("m2.tailnet.example:443", allowed)).toBe(false);
  expect(isAllowedRequestHostHeader("evil.example", allowed)).toBe(false);
  expect(isAllowedRequestHostHeader("192.0.2.1", allowed)).toBe(false);
  expect(isAllowedRequestHostHeader(`${[100, 64, 0, 1].join(".")}:443`, allowed)).toBe(false);
  expect(isAllowedRequestHostHeader("[::1]:47821", allowed)).toBe(false);
  expect(isAllowedRequestHostHeader("m1.tailnet.example:0", allowed)).toBe(false);
  expect(isAllowedRequestHostHeader("m1.tailnet.example:70000", allowed)).toBe(false);
  expect(isAllowedRequestHostHeader("m1.tailnet.example:notaport", allowed)).toBe(false);

  const sampleTsHost = ["host", "tail-abc", "ts", "net"].join(".");
  expect(redactTailscaleDomains(`error on ${sampleTsHost}. and M1.Tailnet.Example`, "m1.tailnet.example")).toBe(
    "error on <redacted-ts-domain> and <redacted-ts-domain>",
  );
  expect(
    redactTailscaleDomains(
      "peer m2.tailnet.example:443 and box.internal. vs evil.example",
      new Set(["m1.tailnet.example", "box.internal"]),
    ),
  ).toBe("peer <redacted-ts-domain>:443 and <redacted-ts-domain> vs evil.example");
});

it("classifies well-formed non-loopback domain Host headers for pending 503 handling", () => {
  expect(isWellFormedNonLoopbackDomainHostHeader("m1.tailnet.example")).toBe(true);
  expect(isWellFormedNonLoopbackDomainHostHeader("M1.Tailnet.Example:8443")).toBe(true);
  expect(isWellFormedNonLoopbackDomainHostHeader("m1.tailnet.example.")).toBe(true);

  expect(isWellFormedNonLoopbackDomainHostHeader(undefined)).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("   ")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("127.0.0.1:47821")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("localhost:47821")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("192.0.2.1")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("192.0.2.1:8080")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("[::1]:47821")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("m1.tailnet.example:0")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("m1.tailnet.example:70000")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("m1.tailnet.example:bad")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("bad host/path")).toBe(false);
  expect(isWellFormedNonLoopbackDomainHostHeader("...")).toBe(false);
});
