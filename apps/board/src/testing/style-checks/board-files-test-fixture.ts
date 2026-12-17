/**
 * Reads and lists board files inside a Vitest (Node) run. Vitest empties `.css` modules
 * (even with `?raw`), and the board tsconfig deliberately has no Node typings, so `node:fs`
 * is fetched at runtime with `process.getBuiltinModule` and called through type guards.
 */
export interface ScannedBoardFile {
  readonly relativePath: string;
  readonly url: URL;
}

interface NodeDirent {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isFile: boolean;
}

interface NodeFsBridge {
  readonly readFileSync: (url: URL, encoding: string) => string;
  readonly readdirSync: (url: URL) => readonly NodeDirent[];
}

function parseNodeDirent(entry: unknown, dirUrl: URL): NodeDirent {
  if (typeof entry !== "object" || entry === null) {
    throw new Error(`invalid directory entry in ${dirUrl.href}`);
  }
  const name: unknown = Reflect.get(entry, "name");
  const isDirectoryFn: unknown = Reflect.get(entry, "isDirectory");
  const isFileFn: unknown = Reflect.get(entry, "isFile");
  if (typeof name !== "string" || typeof isDirectoryFn !== "function" || typeof isFileFn !== "function") {
    throw new Error(`unexpected directory entry shape in ${dirUrl.href}`);
  }
  return {
    name,
    isDirectory: Reflect.apply(isDirectoryFn, entry, []) === true,
    isFile: Reflect.apply(isFileFn, entry, []) === true,
  };
}

function loadNodeFs(): NodeFsBridge {
  const proc: unknown = Reflect.get(globalThis, "process");
  if (typeof proc !== "object" || proc === null) throw new Error("style tests must run under Node");
  const getBuiltinModule: unknown = Reflect.get(proc, "getBuiltinModule");
  if (typeof getBuiltinModule !== "function") throw new Error("process.getBuiltinModule is missing");
  const fs: unknown = Reflect.apply(getBuiltinModule, proc, ["node:fs"]);
  const readFileSync: unknown = typeof fs === "object" && fs !== null ? Reflect.get(fs, "readFileSync") : undefined;
  const readdirSync: unknown = typeof fs === "object" && fs !== null ? Reflect.get(fs, "readdirSync") : undefined;
  if (typeof readFileSync !== "function" || typeof readdirSync !== "function") {
    throw new Error("node:fs readFileSync or readdirSync is missing");
  }
  return {
    readFileSync: (url: URL, encoding: string): string => {
      const text: unknown = Reflect.apply(readFileSync, fs, [url, encoding]);
      if (typeof text !== "string") throw new Error(`could not read ${url.href}`);
      return text;
    },
    readdirSync: (url: URL): readonly NodeDirent[] => {
      const entries: unknown = Reflect.apply(readdirSync, fs, [url, { withFileTypes: true }]);
      if (!Array.isArray(entries)) throw new Error(`could not list ${url.href}`);
      return entries.map((entry: unknown) => parseNodeDirent(entry, url));
    },
  };
}

const nodeFs = loadNodeFs();

export function readTextFile(url: URL): string {
  return nodeFs.readFileSync(url, "utf8");
}

export function readTextFileIfExists(url: URL): string | undefined {
  try {
    return readTextFile(url);
  } catch (error: unknown) {
    const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
    if (code === "ENOENT") return undefined;
    throw error;
  }
}

function collectFilesByExtension(
  dirUrl: URL,
  prefix: string,
  extension: string,
  into: ScannedBoardFile[],
): void {
  for (const entry of nodeFs.readdirSync(dirUrl)) {
    const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory) {
      collectFilesByExtension(new URL(`${encodeURIComponent(entry.name)}/`, dirUrl), relativePath, extension, into);
    } else if (entry.isFile && entry.name.endsWith(extension)) {
      into.push({ relativePath, url: new URL(encodeURIComponent(entry.name), dirUrl) });
    }
  }
}

export function listFilesByExtension(dirUrl: URL, extension: string): readonly ScannedBoardFile[] {
  const dirHref = dirUrl.href.endsWith("/") ? dirUrl.href : `${dirUrl.href}/`;
  const files: ScannedBoardFile[] = [];
  collectFilesByExtension(new URL(dirHref), "", extension, files);
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return files;
}
