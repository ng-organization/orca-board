import { DatabaseSync } from "node:sqlite";
import {
  API_PREFIX,
  CreatePairingOutputSchema,
  ExchangePairingOutputSchema,
  parseJson,
  type CreatePairingOutput,
  type ListDevicesOutput,
} from "@orca-board/contract";
import type { Locator, Page, Response } from "playwright-core";
import { z } from "zod";
import {
  openDevicePage,
  type DevicePageHandle,
  type DeviceProfileId,
  type PairingBoardEnv,
} from "./board-pairing-page-test-fixture.ts";
import { waitForSignedIn } from "./board-pwa-shell-test-fixture.ts";
import { api } from "./device-pairing-test-fixture.ts";
import { listDevicesOk } from "./device-revoke-test-fixture.ts";

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const RATE_LIMIT_GAP_MS = 1_100;

interface RevokeCallRecord {
  readonly deviceId: string;
  readonly path: string;
}

interface RevokeResponseRecord {
  readonly deviceId: string;
  readonly status: number;
}

export interface SignedInBoardHandle extends DevicePageHandle {
  readonly token: string;
  readonly allRequestUrls: () => readonly string[];
  readonly revokeRequests: () => readonly RevokeCallRecord[];
  readonly revokeResponses: () => readonly RevokeResponseRecord[];
  readonly readCreatedPairings: () => Promise<readonly CreatePairingOutput[]>;
}

export interface OpenSignedInOptions {
  readonly profile?: DeviceProfileId;
  readonly locale?: "zh-CN" | "en";
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly installClock?: boolean;
}

export interface SeedDeviceOptions {
  readonly name: string;
  readonly pairedAgoDays?: number;
  readonly lastUsedAgoDays?: number;
  readonly lastUsedAgoHours?: number;
}

export interface SeededDevice {
  readonly deviceId: string;
  readonly name: string;
  readonly token: string;
  readonly pairedAt: string;
  readonly lastUsedAt: string;
}

function extractRevokeDeviceId(pathname: string): string | null {
  const prefix = `${API_PREFIX}/devices/`;
  if (!pathname.startsWith(prefix)) return null;
  const raw = pathname.slice(prefix.length);
  return raw.length > 0 ? decodeURIComponent(raw) : null;
}

async function captureCreatedPairing(res: Response, out: CreatePairingOutput[]): Promise<void> {
  const text = await res.text();
  out.push(parseJson(text, CreatePairingOutputSchema));
}

async function readBackendServerNowMs(env: PairingBoardEnv): Promise<number> {
  const list = await listDevicesOk(env.server);
  return Date.parse(list.serverTime);
}

export function listBackendDevices(env: PairingBoardEnv): Promise<ListDevicesOutput> {
  return listDevicesOk(env.server);
}

export async function seedNamedDevice(env: PairingBoardEnv, options: SeedDeviceOptions): Promise<SeededDevice> {
  const pairing = await env.mintPairing();
  env.advanceClock(RATE_LIMIT_GAP_MS);
  const res = await api(env.server, "POST", "/pairing/exchange", {
    body: { kind: "one_time_code", code: pairing.code, deviceName: options.name },
  });
  if (res.status !== 200) {
    throw new Error(`seedNamedDevice exchange failed (${String(res.status)}): ${res.text}`);
  }
  const exchanged = parseJson(res.text, ExchangePairingOutputSchema);
  let pairedAt = exchanged.device.pairedAt;
  let lastUsedAt = exchanged.device.lastUsedAt;
  if (
    options.pairedAgoDays !== undefined ||
    options.lastUsedAgoDays !== undefined ||
    options.lastUsedAgoHours !== undefined
  ) {
    const nowMs = await readBackendServerNowMs(env);
    const lastUsedOffsetMs =
      (options.lastUsedAgoDays ?? 0) * MS_PER_DAY + (options.lastUsedAgoHours ?? 0) * MS_PER_HOUR;
    const pairedOffsetMs = Math.max((options.pairedAgoDays ?? 0) * MS_PER_DAY, lastUsedOffsetMs);
    pairedAt = new Date(nowMs - pairedOffsetMs).toISOString();
    lastUsedAt = new Date(nowMs - lastUsedOffsetMs).toISOString();
    const db = new DatabaseSync(env.server.config.paths.dbFile);
    try {
      db.prepare("UPDATE devices SET paired_at = ?, last_used_at = ? WHERE device_id = ?").run(
        pairedAt,
        lastUsedAt,
        exchanged.device.id,
      );
    } finally {
      db.close();
    }
  }
  return { deviceId: exchanged.device.id, name: options.name, token: exchanged.token, pairedAt, lastUsedAt };
}

export async function openSignedInBoard(
  env: PairingBoardEnv,
  options: OpenSignedInOptions = {},
): Promise<SignedInBoardHandle> {
  const profile = options.profile ?? "desktop_chrome";
  const handle = await openDevicePage(env.browser, profile, {
    ...(options.locale !== undefined ? { locale: options.locale } : {}),
    ...(options.viewport !== undefined ? { viewport: options.viewport } : {}),
  });
  const requestUrls: string[] = [];
  const revokeCalls: RevokeCallRecord[] = [];
  const revokeRes: RevokeResponseRecord[] = [];
  const createdPairings: CreatePairingOutput[] = [];
  const pendingReads: Promise<void>[] = [];

  handle.page.on("request", (req) => {
    requestUrls.push(req.url());
    const pathname = new URL(req.url()).pathname;
    const deviceId = req.method() === "DELETE" ? extractRevokeDeviceId(pathname) : null;
    if (deviceId !== null) revokeCalls.push({ deviceId, path: pathname });
  });
  handle.page.on("response", (res) => {
    const pathname = new URL(res.url()).pathname;
    if (res.request().method() === "POST" && pathname === `${API_PREFIX}/pairing` && res.status() === 200) {
      pendingReads.push(captureCreatedPairing(res, createdPairings));
    }
    const deviceId = res.request().method() === "DELETE" ? extractRevokeDeviceId(pathname) : null;
    if (deviceId !== null) revokeRes.push({ deviceId, status: res.status() });
  });

  if (options.installClock === true) {
    const serverNowMs = await readBackendServerNowMs(env);
    await handle.page.clock.install({ time: serverNowMs });
  }
  const code = await env.mintCode();
  await handle.page.goto(`${env.origin}/#code=${encodeURIComponent(code)}`);
  await waitForSignedIn(handle.page);
  const token = handle.bearerTokens()[0];
  if (token === undefined) throw new Error("Board signed in without sending a bearer token");

  return {
    ...handle,
    token,
    allRequestUrls: () => [...requestUrls],
    revokeRequests: () => [...revokeCalls],
    revokeResponses: () => [...revokeRes],
    readCreatedPairings: async () => {
      await Promise.all(pendingReads);
      return [...createdPairings];
    },
  };
}

export function findExternalRequestUrls(urls: readonly string[], allowedOrigin: string): readonly string[] {
  const external: string[] = [];
  for (const raw of urls) {
    const parsed = new URL(raw);
    if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "about:") continue;
    if (parsed.origin !== allowedOrigin) external.push(raw);
  }
  return external;
}

export async function findVisibleDeviceRow(page: Page, deviceName: string): Promise<Locator> {
  const candidates = page.locator('[role="listitem"], li, [role="row"], tr').filter({ hasText: deviceName });
  const count = await candidates.count();
  let best: Locator | null = null;
  let bestLen = Number.POSITIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    const item = candidates.nth(i);
    if (!(await item.isVisible())) continue;
    const text = (await item.innerText()).trim();
    if (text.length < bestLen) {
      best = item;
      bestLen = text.length;
    }
  }
  if (best === null) {
    throw new Error(`Could not find visible device row for "${deviceName}"`);
  }
  return best;
}

interface BrowserRemovableNode {
  readonly remove: () => void;
}

interface BrowserRowElement {
  readonly cloneNode: (deep: boolean) => BrowserRowElement;
  readonly querySelectorAll: (selector: string) => Iterable<BrowserRemovableNode>;
  readonly textContent: string | null;
}

export async function readRowTextWithoutButtons(row: Locator): Promise<string> {
  return z.string().parse(
    await row.evaluate((el: BrowserRowElement) => {
      const clone = el.cloneNode(true);
      for (const btn of clone.querySelectorAll('button, [role="button"]')) {
        btn.remove();
      }
      return (clone.textContent ?? "").replace(/\s+/gu, " ").trim();
    }),
  );
}

export interface ConfirmControls {
  readonly cancelButton: Locator;
  readonly confirmButton: Locator;
}

export async function findConfirmControls(
  page: Page,
  row: Locator,
  cancelPattern: RegExp,
  confirmPattern: RegExp,
): Promise<ConfirmControls> {
  const dialogs = page.locator('[role="alertdialog"], [role="dialog"]');
  const dialogCount = await dialogs.count();
  for (let i = dialogCount - 1; i >= 0; i -= 1) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible())) continue;
    const cancelBtn = dialog.getByRole("button", { name: cancelPattern }).first();
    if (await cancelBtn.isVisible()) {
      const confirmBtn = dialog.getByRole("button", { name: confirmPattern }).first();
      return { cancelButton: cancelBtn, confirmButton: confirmBtn };
    }
  }
  const inlineCancel = row.getByRole("button", { name: cancelPattern }).first();
  await inlineCancel.waitFor({ state: "visible", timeout: 5_000 });
  const inlineConfirm = row.getByRole("button", { name: confirmPattern }).first();
  return { cancelButton: inlineCancel, confirmButton: inlineConfirm };
}

export async function readElementBounds(locator: Locator, label: string): Promise<{
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}> {
  await locator.waitFor({ state: "visible", timeout: 5_000 });
  const box = await locator.boundingBox();
  if (box === null) throw new Error(`${label} has no visible bounding box`);
  return box;
}
