import { expect, it } from "vitest";
import {
  OWNER_TOKEN_STORAGE_KEY,
  consumeOneTimeCodeFromLocation,
  createBrowserCredentialStore,
  extractOneTimeCodeFromHash,
  type StorageLike,
} from "./auth.ts";
import { formatStatusDuration } from "../../shared/store/duration.ts";
import {
  LOCALE_STORAGE_KEY,
  detectInitialLocale,
  persistLocale,
  toggleLocale,
} from "./locale.ts";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

it("extracts one-time code from hash and strips the fragment from browser history", () => {
  expect(extractOneTimeCodeFromHash("")).toBeNull();
  expect(extractOneTimeCodeFromHash("#other=1")).toBeNull();
  expect(extractOneTimeCodeFromHash("#code=abc_123-XYZ")).toBe("abc_123-XYZ");
  expect(extractOneTimeCodeFromHash("#view=board&code=secret99")).toBe("secret99");

  const replacedUrls: string[] = [];
  const loc = {
    location: { pathname: "/", search: "?tab=all", hash: "#code=otc_42" },
    history: {
      replaceState: (...args: readonly unknown[]) => {
        const url = args[2];
        replacedUrls.push(typeof url === "string" ? url : "");
      },
    },
  };
  expect(consumeOneTimeCodeFromLocation(loc)).toBe("otc_42");
  expect(replacedUrls).toEqual(["/?tab=all"]);
});

it("reads, writes, hydrates, and clears credentials in injected StorageLike", async () => {
  const storage = createMemoryStorage();
  const store = createBrowserCredentialStore(storage);
  expect(store.read()).toBeNull();
  store.write("tok-owner-123");
  expect(storage.getItem(OWNER_TOKEN_STORAGE_KEY)).toBe("tok-owner-123");
  expect(store.read()).toBe("tok-owner-123");
  expect(await store.hydrate?.()).toBe("tok-owner-123");
  store.clear();
  expect(store.read()).toBeNull();
});

it("persists and toggles locale with fallback to browser language", () => {
  const storage = createMemoryStorage();
  expect(detectInitialLocale({ storage, navigatorLanguage: "en-US" })).toBe("en");
  expect(detectInitialLocale({ storage, navigatorLanguage: "zh-CN" })).toBe("zh-CN");
  persistLocale("en", storage);
  expect(storage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
  expect(detectInitialLocale({ storage, navigatorLanguage: "zh-CN" })).toBe("en");
  expect(toggleLocale("en")).toBe("zh-CN");
  expect(toggleLocale("zh-CN")).toBe("en");
});

it("formats status duration in zh-CN and en relative to server-calibrated clock", () => {
  const base = Date.parse("2026-12-06T12:00:00.000Z");
  expect(formatStatusDuration("zh-CN", "2026-12-06T11:59:30.000Z", base)).toBe("不到 1 分钟");
  expect(formatStatusDuration("en", "2026-12-06T11:59:30.000Z", base)).toBe("< 1m");
  expect(formatStatusDuration("zh-CN", "2026-12-06T11:45:00.000Z", base)).toBe("15 分钟");
  expect(formatStatusDuration("en", "2026-12-06T09:30:00.000Z", base)).toBe("2h 30m");
  expect(formatStatusDuration("zh-CN", "2026-12-05T10:00:00.000Z", base)).toBe("1 天 2 小时");
});
