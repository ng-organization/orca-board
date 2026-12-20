// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  readBrowserStorageItem,
  tryGetBrowserStorage,
  tryReadStorageItem,
  tryRemoveStorageItem,
  tryWriteStorageItem,
  writeBrowserStorageItem,
  type BrowserStorageKind,
  type StorageLike,
} from "./safe-storage.ts";

const STORAGE_PROPS = ["localStorage", "sessionStorage"] as const;
const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

function throwBlocked(): never {
  throw new DOMException("The operation is insecure.", "SecurityError");
}

function createThrowingStorage(): StorageLike {
  return {
    getItem: throwBlocked,
    setItem: throwBlocked,
    removeItem: throwBlocked,
  };
}

function installThrowingGetters(): void {
  for (const name of STORAGE_PROPS) {
    if (!savedDescriptors.has(name)) {
      savedDescriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    }
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get: throwBlocked,
    });
  }
}

function installThrowingMethods(): void {
  const storage = createThrowingStorage();
  for (const name of STORAGE_PROPS) {
    if (!savedDescriptors.has(name)) {
      savedDescriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    }
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get: () => storage,
    });
  }
}

afterEach(() => {
  for (const [name, descriptor] of savedDescriptors) {
    if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
    else Object.defineProperty(globalThis, name, descriptor);
  }
  savedDescriptors.clear();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
  vi.unstubAllGlobals();
});

it.each(["local", "session"] as const satisfies readonly BrowserStorageKind[])(
  "reads and writes %s browser storage when available",
  (kind) => {
    expect(readBrowserStorageItem(kind, "sample-key")).toBeNull();
    expect(writeBrowserStorageItem(kind, "sample-key", "v1")).toBe(true);
    expect(readBrowserStorageItem(kind, "sample-key")).toBe("v1");

    const storageRes = tryGetBrowserStorage(kind);
    expect(storageRes.ok).toBe(true);
    const storage = storageRes.ok ? storageRes.value : null;
    expect(tryRemoveStorageItem(storage, "sample-key")).toEqual({ ok: true, value: true });
    expect(readBrowserStorageItem(kind, "sample-key")).toBeNull();
  },
);

it.each(["local", "session"] as const satisfies readonly BrowserStorageKind[])(
  "catches getter SecurityError on %s storage and falls back safely",
  (kind) => {
    installThrowingGetters();
    const res = tryGetBrowserStorage(kind);
    expect(res.ok).toBe(false);
    expect(readBrowserStorageItem(kind, "k")).toBeNull();
    expect(writeBrowserStorageItem(kind, "k", "v")).toBe(false);
  },
);

it.each(["local", "session"] as const satisfies readonly BrowserStorageKind[])(
  "catches method SecurityError on %s storage and falls back safely",
  (kind) => {
    installThrowingMethods();
    const storageRes = tryGetBrowserStorage(kind);
    expect(storageRes.ok).toBe(true);
    const storage = storageRes.ok ? storageRes.value : null;
    expect(tryReadStorageItem(storage, "k").ok).toBe(false);
    expect(tryWriteStorageItem(storage, "k", "v").ok).toBe(false);
    expect(tryRemoveStorageItem(storage, "k").ok).toBe(false);
    expect(readBrowserStorageItem(kind, "k")).toBeNull();
    expect(writeBrowserStorageItem(kind, "k", "v")).toBe(false);
  },
);

it("handles null storage and missing window cleanly", () => {
  expect(tryReadStorageItem(null, "k")).toEqual({ ok: true, value: null });
  expect(tryWriteStorageItem(null, "k", "v")).toEqual({ ok: true, value: true });
  expect(tryRemoveStorageItem(null, "k")).toEqual({ ok: true, value: true });

  vi.stubGlobal("window", undefined);
  expect(tryGetBrowserStorage("local")).toEqual({ ok: true, value: null });
  expect(readBrowserStorageItem("session", "k")).toBeNull();
  expect(writeBrowserStorageItem("session", "k", "v")).toBe(false);
});
