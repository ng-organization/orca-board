import { TAILSCALE_TIMEOUT_MS, type TailscaleCommandOutcome, type TailscaleReadOnlyArgs } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createTailscaleHostResolver, type TailscaleHostResolver } from "./tailscale-host-resolver.ts";
import { createRecordingLogger } from "./tailscale-host-resolver-test-fixture.ts";

// #818 acceptance AC5 (defaults): one `tailscale status --json` may take up to 10s, and startup waits up to 2s for
// the first probe to settle, but a probe that settles at once (e.g. ENOENT -> not_installed) does not wait at all.

const started: TailscaleHostResolver[] = [];

afterEach(async () => {
  while (started.length > 0) await started.pop()?.stop();
  vi.useRealTimers();
});

type ProbeRunner = (options: { readonly args: TailscaleReadOnlyArgs; readonly signal: AbortSignal }) => Promise<TailscaleCommandOutcome>;

/** Never answers until the resolver aborts it on stop(). */
const hangingProbe: ProbeRunner = ({ signal }) =>
  new Promise<TailscaleCommandOutcome>((resolvePromise) => {
    signal.addEventListener("abort", () => { resolvePromise({ ok: false, kind: "failed", detail: "aborted" }); }, { once: true });
  });

interface StartedWithDefaultGrace {
  readonly resolver: TailscaleHostResolver;
  readonly isSettled: () => boolean;
  readonly startPromise: Promise<void>;
}

function startWithDefaultGrace(runStatusProbe: ProbeRunner): StartedWithDefaultGrace {
  const resolver = createTailscaleHostResolver({ platform: "linux", refreshSeconds: 30, logger: createRecordingLogger(), runStatusProbe });
  started.push(resolver);
  let settled = false;
  const startPromise = resolver.start().then(() => { settled = true; });
  return { resolver, isSettled: () => settled, startPromise };
}

it("AC5：默认单次 tailscale status --json 超时 TAILSCALE_TIMEOUT_MS 为 10_000", () => {
  expect(TAILSCALE_TIMEOUT_MS).toBe(10_000);
});

it("AC5：不传 initialSettleGraceMs 时启动最多等首次探活 2_000ms——1_999ms 时仍在等、2_000ms 时放行，状态保持 pending", async () => {
  vi.useFakeTimers();
  const { resolver, isSettled, startPromise } = startWithDefaultGrace(hangingProbe);

  await vi.advanceTimersByTimeAsync(1_999);
  expect(isSettled(), "1_999ms 时 start() 仍在等首次探活").toBe(false);
  expect(resolver.getHostStatus()).toEqual({ status: "pending" });

  await vi.advanceTimersByTimeAsync(1);
  expect(isSettled(), "2_000ms 时 start() 放行").toBe(true);
  expect(resolver.getHostStatus()).toEqual({ status: "pending" });
  expect(resolver.getAllowedHosts().size).toBe(0);
  await startPromise;
});

it("AC5：不传 initialSettleGraceMs 时首次探活立即报 not_installed（无 Tailscale 的 ENOENT）——start() 不空等，假时钟未前进就已放行", async () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  const { resolver, isSettled, startPromise } = startWithDefaultGrace(() => Promise.resolve({ ok: false, kind: "not_installed" }));

  await vi.advanceTimersByTimeAsync(0);
  expect(isSettled()).toBe(true);
  expect(Date.now() - startedAt).toBe(0);
  expect(resolver.getHostStatus()).toEqual({ status: "unavailable", reason: "not_installed" });
  await startPromise;
});
