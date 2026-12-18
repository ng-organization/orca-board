import { contract } from "@orca-board/contract";
import { expect, it } from "vitest";
import { executeOpenCommand } from "./open-command.ts";

it("executeOpenCommand skips the desktop browser when ORCA_NO_BROWSER is truthy and still returns the #code= link without a failure warning", async () => {
  const origin = ["http", "://127.0.0.1:48210"].join("");
  const fetchImpl = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          code: "one_time_code_0123456789abcdef",
          shortCode: "AB23CD45",
          expiresAt: "2026-12-06T12:03:00Z",
          ttlSeconds: 180,
          boardUrl: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  const calls: string[] = [];
  const run = (noBrowser: string | undefined) =>
    executeOpenCommand({
      router: contract,
      baseUrl: origin,
      apiBaseUrl: `${origin}/api`,
      token: "owner_token_0123456789abcdef0123456789abcdef",
      env: noBrowser === undefined ? {} : { ORCA_NO_BROWSER: noBrowser },
      fetchImpl,
      openBrowser: (url) => {
        calls.push(url);
        return Promise.resolve({ opened: true });
      },
    });

  for (const value of ["1", "true", " TRUE "]) {
    const res = await run(value);
    expect(res.ok && res.output.url).toBe(`${origin}/#code=one_time_code_0123456789abcdef`);
    expect(res.ok && res.output.opened).toBe(false);
    expect(res.ok ? res.output.warningKey : "err").toBeUndefined();
  }
  expect(calls).toEqual([]);
  for (const value of [undefined, "", "0", "false"]) {
    const res = await run(value);
    expect(res.ok && res.output.opened).toBe(true);
  }
  expect(calls).toHaveLength(4);
});
