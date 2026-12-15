import { expect, it } from "vitest";
import { createBoardApiClient, getErrorMessageKey } from "./api-client.ts";

it("serializes devices.list, devices.revoke, and pairing.create for #573", async () => {
  const seen: { readonly method: string; readonly path: string }[] = [];
  const devId = "dev:0194b8c2a1f04e7b";
  const now = "2026-12-15T10:00:00.000Z";
  const baseUrl = `${["http", "://"].join("")}127.0.0.1:47130`;
  const bundle = createBoardApiClient({
    baseUrl,
    getToken: () => "tok-owner",
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = decodeURIComponent(new URL(req.url).pathname);
      seen.push({ method: req.method, path });
      if (req.method === "GET" && path === "/api/devices") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              serverTime: now,
              currentDeviceId: devId,
              devices: [{ id: devId, name: "Desk Mac", pairedAt: now, lastUsedAt: now }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (req.method === "POST" && path === "/api/pairing") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              code: "otc_board_new_device_12345",
              shortCode: "W4HS9K2M",
              expiresAt: "2026-12-15T10:03:00.000Z",
              ttlSeconds: 180,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ deviceId: devId, revokedAt: now }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    },
  });

  const listed = await bundle.client.devices.list();
  expect(listed.currentDeviceId).toBe(devId);
  expect(listed.devices).toHaveLength(1);

  const created = await bundle.client.pairing.create({});
  expect(created.shortCode).toBe("W4HS9K2M");
  expect(created.ttlSeconds).toBe(180);

  const revoked = await bundle.client.devices.revoke({ deviceId: devId });
  expect(revoked.deviceId).toBe(devId);

  expect(seen).toEqual([
    { method: "GET", path: "/api/devices" },
    { method: "POST", path: "/api/pairing" },
    { method: "DELETE", path: `/api/devices/${devId}` },
  ]);
  expect(getErrorMessageKey("DEVICE_NOT_FOUND")).toBe("errors.message.device_not_found");
});
