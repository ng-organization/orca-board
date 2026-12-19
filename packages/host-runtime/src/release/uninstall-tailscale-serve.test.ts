import { expect, it } from "vitest";
import {
  buildTailscaleServeOffArgs,
  parseTailscaleServeTargetsForPort,
} from "./uninstall-tailscale-serve.ts";

it("selects only 127.0.0.1:<port> and localhost:<port> mounts and builds exact off args without reset", async () => {
  const port = 19887;
  const statusJson = JSON.stringify({
    TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "9443": { HTTPS: true }, "10000": { HTTPS: true } },
    Web: {
      "node.example.invalid:8443": {
        Handlers: {
          "/": { Proxy: `http://localhost:${String(port)}` },
        },
      },
      "node.example.invalid:443": {
        Handlers: {
          "/": { Proxy: `http://127.0.0.1:${String(port)}` },
          "/grafana": { Proxy: "http://127.0.0.1:3001" },
        },
      },
      "node.example.invalid:9443": {
        Handlers: {
          "/orca": { Proxy: `http://127.0.0.1:${String(port)}` },
        },
      },
      "node.example.invalid:10000": {
        Handlers: {
          "/": { Proxy: `http://192.168.7.7:${String(port)}` },
        },
      },
    },
  });

  const parsed = await parseTailscaleServeTargetsForPort(statusJson, port);
  expect(parsed).toEqual({
    ok: true,
    targets: [
      {
        httpsPort: "443",
        mountPath: "/",
        proxyUrl: `http://127.0.0.1:${String(port)}`,
        offArgs: ["serve", "--https=443", "off"],
      },
      {
        httpsPort: "8443",
        mountPath: "/",
        proxyUrl: `http://localhost:${String(port)}`,
        offArgs: ["serve", "--https=8443", "off"],
      },
      {
        httpsPort: "9443",
        mountPath: "/orca",
        proxyUrl: `http://127.0.0.1:${String(port)}`,
        offArgs: ["serve", "--https=9443", "--set-path=/orca", "off"],
      },
    ],
  });

  for (const target of parsed.ok ? parsed.targets : []) {
    expect(target.offArgs).not.toContain("reset");
  }
  expect(buildTailscaleServeOffArgs("443", "/")).toEqual(["serve", "--https=443", "off"]);
  expect(buildTailscaleServeOffArgs("443", "/sub")).toEqual(["serve", "--https=443", "--set-path=/sub", "off"]);
});

it("handles empty Web config and rejects malformed JSON or out-of-range port", async () => {
  expect(await parseTailscaleServeTargetsForPort("{}", 47821)).toEqual({ ok: true, targets: [] });
  expect((await parseTailscaleServeTargetsForPort("{broken", 47821)).ok).toBe(false);
  expect((await parseTailscaleServeTargetsForPort("{}", 0)).ok).toBe(false);
});
