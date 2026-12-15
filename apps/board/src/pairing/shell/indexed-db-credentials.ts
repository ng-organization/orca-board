export const CREDENTIAL_DB_NAME = "orca-board";
export const CREDENTIAL_DB_VERSION = 1;
export const CREDENTIAL_STORE_NAME = "credentials";
export const CREDENTIAL_RECORD_KEY = "device-token";

export interface IndexedDbRequestLike {
  readonly result: unknown;
  readonly error: Error | null;
  addEventListener(type: "success" | "error", listener: () => void): void;
}

export interface IndexedDbObjectStoreLike {
  get(query: string): IndexedDbRequestLike;
  put(value: string, key?: string): IndexedDbRequestLike;
  delete(query: string): IndexedDbRequestLike;
}

export interface IndexedDbTransactionLike {
  readonly error: Error | null;
  objectStore(name: string): IndexedDbObjectStoreLike;
  addEventListener(
    type: "complete" | "error" | "abort",
    listener: () => void,
  ): void;
}

export interface IndexedDbStoreNamesLike {
  contains(name: string): boolean;
}

export interface IndexedDbDatabaseLike {
  readonly objectStoreNames: IndexedDbStoreNamesLike;
  createObjectStore(name: string): unknown;
  transaction(
    storeNames: string,
    mode?: "readonly" | "readwrite",
  ): IndexedDbTransactionLike;
  close(): void;
}

export interface IndexedDbOpenRequestLike {
  readonly result: IndexedDbDatabaseLike;
  readonly error: Error | null;
  addEventListener(
    type: "upgradeneeded" | "success" | "error" | "blocked",
    listener: () => void,
  ): void;
}

export interface IndexedDbFactoryLike {
  open(name: string, version?: number): IndexedDbOpenRequestLike;
}

export interface PersistentStorageLike {
  persist?: () => Promise<boolean>;
  persisted?: () => Promise<boolean>;
}

export type IndexedDbReadOutcome =
  | { readonly ok: true; readonly token: string | null }
  | { readonly ok: false; readonly reason: string };

export type IndexedDbWriteOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function formatErrorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeTokenValue(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function tryStartOpenRequest(
  indexedDb: IndexedDbFactoryLike,
):
  | { readonly ok: true; readonly request: IndexedDbOpenRequestLike }
  | { readonly ok: false; readonly reason: string } {
  try {
    return {
      ok: true,
      request: indexedDb.open(CREDENTIAL_DB_NAME, CREDENTIAL_DB_VERSION),
    };
  } catch (err: unknown) {
    return { ok: false, reason: formatErrorReason(err) };
  }
}

function openCredentialDatabase(
  indexedDb: IndexedDbFactoryLike,
): Promise<
  | { readonly ok: true; readonly db: IndexedDbDatabaseLike }
  | { readonly ok: false; readonly reason: string }
> {
  const started = tryStartOpenRequest(indexedDb);
  if (!started.ok) {
    return Promise.resolve(started);
  }
  const { request } = started;
  return new Promise((resolve) => {
    let settled = false;
    const finishFailure = (reason: string): void => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, reason });
    };
    request.addEventListener("upgradeneeded", () => {
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(CREDENTIAL_STORE_NAME)) {
          db.createObjectStore(CREDENTIAL_STORE_NAME);
        }
      } catch (err: unknown) {
        finishFailure(formatErrorReason(err));
      }
    });
    request.addEventListener("error", () => {
      finishFailure(formatErrorReason(request.error ?? "indexeddb_open_error"));
    });
    request.addEventListener("blocked", () => {
      finishFailure("indexeddb_open_blocked");
    });
    request.addEventListener("success", () => {
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      resolve({ ok: true, db: request.result });
    });
  });
}

export async function readTokenFromIndexedDb(
  indexedDb: IndexedDbFactoryLike,
): Promise<IndexedDbReadOutcome> {
  const opened = await openCredentialDatabase(indexedDb);
  if (!opened.ok) {
    return opened;
  }
  const { db } = opened;
  try {
    return await new Promise<IndexedDbReadOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: IndexedDbReadOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      try {
        const tx = db.transaction(CREDENTIAL_STORE_NAME, "readonly");
        const req = tx.objectStore(CREDENTIAL_STORE_NAME).get(CREDENTIAL_RECORD_KEY);
        req.addEventListener("success", () => {
          finish({ ok: true, token: normalizeTokenValue(req.result) });
        });
        req.addEventListener("error", () => {
          finish({ ok: false, reason: formatErrorReason(req.error ?? "indexeddb_get_error") });
        });
        tx.addEventListener("abort", () => {
          finish({ ok: false, reason: formatErrorReason(tx.error ?? "indexeddb_tx_aborted") });
        });
      } catch (err: unknown) {
        finish({ ok: false, reason: formatErrorReason(err) });
      }
    });
  } finally {
    db.close();
  }
}

function runWriteTransaction(
  db: IndexedDbDatabaseLike,
  mutateStore: (store: IndexedDbObjectStoreLike) => IndexedDbRequestLike,
): Promise<IndexedDbWriteOutcome> {
  return new Promise<IndexedDbWriteOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: IndexedDbWriteOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    try {
      const tx = db.transaction(CREDENTIAL_STORE_NAME, "readwrite");
      const req = mutateStore(tx.objectStore(CREDENTIAL_STORE_NAME));
      req.addEventListener("error", () => {
        finish({ ok: false, reason: formatErrorReason(req.error ?? "indexeddb_write_error") });
      });
      tx.addEventListener("complete", () => {
        finish({ ok: true });
      });
      tx.addEventListener("error", () => {
        finish({ ok: false, reason: formatErrorReason(tx.error ?? "indexeddb_tx_error") });
      });
      tx.addEventListener("abort", () => {
        finish({ ok: false, reason: formatErrorReason(tx.error ?? "indexeddb_tx_aborted") });
      });
    } catch (err: unknown) {
      finish({ ok: false, reason: formatErrorReason(err) });
    }
  });
}

export async function writeTokenToIndexedDb(
  indexedDb: IndexedDbFactoryLike,
  token: string,
): Promise<IndexedDbWriteOutcome> {
  const opened = await openCredentialDatabase(indexedDb);
  if (!opened.ok) {
    return opened;
  }
  try {
    return await runWriteTransaction(opened.db, (store) =>
      store.put(token, CREDENTIAL_RECORD_KEY),
    );
  } finally {
    opened.db.close();
  }
}

export async function deleteTokenFromIndexedDb(
  indexedDb: IndexedDbFactoryLike,
): Promise<IndexedDbWriteOutcome> {
  const opened = await openCredentialDatabase(indexedDb);
  if (!opened.ok) {
    return opened;
  }
  try {
    return await runWriteTransaction(opened.db, (store) =>
      store.delete(CREDENTIAL_RECORD_KEY),
    );
  } finally {
    opened.db.close();
  }
}

export async function requestPersistentStorage(
  storageManager: PersistentStorageLike | null,
): Promise<
  | { readonly ok: true; readonly persisted: boolean }
  | { readonly ok: false; readonly reason: string }
> {
  if (storageManager === null || typeof storageManager.persist !== "function") {
    return { ok: true, persisted: false };
  }
  try {
    if (typeof storageManager.persisted === "function") {
      const already = await storageManager.persisted();
      if (already) {
        return { ok: true, persisted: true };
      }
    }
    const granted = await storageManager.persist();
    return { ok: true, persisted: granted };
  } catch (err: unknown) {
    return { ok: false, reason: formatErrorReason(err) };
  }
}
