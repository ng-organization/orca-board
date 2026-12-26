import { once } from "node:events";
import * as fs from "node:fs";
import { mkdir as mkdirNamed } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordMade } from "./temp-ledger-hooks-fs.ts";
import { ledgerEnvChanges, literalPathsIn } from "./temp-ledger-hooks-process.ts";
import { TEMP_LEDGER_ENV, beginCreate, decodeRuns, encodeRuns, ledgerFileOf, voidFailed } from "./temp-ledger-recorder.ts";
import { closeTempLedger, leaveTempLedger, openTempLedger } from "./temp-ledger.ts";

interface LedgerSandbox {
  readonly root: string;
  readonly runRoot: string;
  readonly shared: string;
  /** 指向 shared 的符号链接，像 macOS 的 /tmp。 */
  readonly alias: string;
}

let box: LedgerSandbox;

beforeEach(() => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "temp-ledger-unit-")));
  box = { root, runRoot: join(root, "run"), shared: join(root, "shared"), alias: join(root, "alias") };
  fs.mkdirSync(box.runRoot);
  fs.mkdirSync(box.shared);
  fs.symlinkSync(box.shared, box.alias);
  fs.writeFileSync(join(root, "source"), "x");
  openTempLedger({ runRoot: box.runRoot, baseDirs: [box.shared] });
});

afterEach(() => {
  leaveTempLedger(box.runRoot);
  fs.rmSync(box.root, { recursive: true, force: true });
});

const at = (name: string): string => join(box.shared, name);
const source = (): string => join(box.root, "source");
const recorded = (): string[] => [...closeTempLedger(box.runRoot)].map((path) => basename(path)).sort();
const present = (): string[] => fs.readdirSync(box.shared).filter((name) => name.startsWith("orca-")).sort();

/** 模拟别人先建好的东西：不进账，之后换一本新账再开记。 */
function madeByOthers(make: () => void): void {
  leaveTempLedger(box.runRoot);
  make();
  fs.rmSync(ledgerFileOf(box.runRoot));
  openTempLedger({ runRoot: box.runRoot, baseDirs: [box.shared] });
}

describe("temp ledger records every way an orca-* entry can appear", () => {
  it("sync calls", () => {
    fs.mkdirSync(join(box.shared, "orca-mkdir", "a", "b"), { recursive: true });
    fs.mkdtempSync(at("orca-mkdtemp-"));
    fs.mkdtempDisposableSync(at("orca-disposable-"));
    fs.writeFileSync(at("orca-write"), "x");
    fs.appendFileSync(at("orca-append"), "x");
    fs.closeSync(fs.openSync(Buffer.from(at("orca-open")), "w"));
    fs.closeSync(fs.openSync(at("orca-open-numeric"), fs.constants.O_CREAT | fs.constants.O_WRONLY));
    fs.copyFileSync(source(), at("orca-copy"));
    fs.cpSync(source(), at("orca-cp"));
    fs.linkSync(source(), at("orca-link"));
    fs.symlinkSync(source(), at("orca-symlink"));
    fs.renameSync(source(), at("orca-rename"));
    new DatabaseSync(at("orca-sqlite")).close();
    expect(present()).toHaveLength(13);
    expect(recorded()).toEqual(present());
  });

  it("promise calls, including named imports", async () => {
    const calls = fs.promises;
    await mkdirNamed(at("orca-mkdir"));
    await calls.mkdtemp(at("orca-mkdtemp-"));
    await calls.mkdtempDisposable(at("orca-disposable-"));
    await calls.writeFile(at("orca-write"), "x");
    await calls.appendFile(at("orca-append"), "x");
    await (await calls.open(at("orca-open"), "a")).close();
    await calls.copyFile(source(), at("orca-copy"));
    await calls.cp(source(), at("orca-cp"));
    await calls.link(source(), at("orca-link"));
    await calls.symlink(source(), at("orca-symlink"));
    await calls.rename(source(), at("orca-rename"));
    expect(present()).toHaveLength(11);
    expect(recorded()).toEqual(present());
  });

});

describe("temp ledger records callback-style creators and sockets", () => {
  it("callback calls and write streams", async () => {
    await promisify(fs.mkdir)(at("orca-mkdir"));
    await promisify(fs.mkdtemp)(at("orca-mkdtemp-"));
    await promisify(fs.writeFile)(at("orca-write"), "x");
    await promisify(fs.appendFile)(at("orca-append"), "x");
    fs.closeSync(await promisify(fs.open)(at("orca-open"), "wx"));
    await promisify(fs.copyFile)(source(), at("orca-copy"));
    await promisify(fs.cp)(source(), at("orca-cp"));
    await promisify(fs.link)(source(), at("orca-link"));
    await promisify(fs.symlink)(source(), at("orca-symlink"));
    await promisify(fs.rename)(source(), at("orca-rename"));
    const stream = fs.createWriteStream(at("orca-stream"));
    await new Promise((done) => { stream.end(done); });
    expect(present()).toHaveLength(11);
    expect(recorded()).toEqual(present());
  });

  it("unix sockets", async () => {
    const base = fs.mkdtempSync(join(process.env["ORCA_SHORT_SOCKET_DIR"] ?? tmpdir(), "led-"));
    const run = join(box.root, "socket-run");
    fs.mkdirSync(run);
    fs.mkdirSync(join(base, "orca-others"));
    openTempLedger({ runRoot: run, baseDirs: [fs.realpathSync(base)] });
    const servers = [createServer(), createServer(), createServer()];
    try {
      await new Promise<void>((done) => { servers[0]?.listen(join(base, "orca-1"), done); });
      await new Promise<void>((done) => { servers[1]?.listen({ path: join(base, "orca-2") }, done); });
      await new Promise<void>((done) => { servers[2]?.listen(join(base, "orca-others", "s"), done); });
      expect([...closeTempLedger(run)].map((path) => basename(path)).sort()).toEqual(["orca-1", "orca-2"]);
    } finally {
      leaveTempLedger(run);
      for (const server of servers) await new Promise((done) => { server.close(done); });
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("temp ledger records only what this run made", () => {
  it("resolves symlinked bases to the real path", () => {
    fs.writeFileSync(join(box.alias, "orca-alias"), "x");
    expect([...closeTempLedger(box.runRoot)]).toEqual([at("orca-alias")]);
  });

  it("skips entries that already existed, deeper or unrelated paths, reads, and failed calls", async () => {
    madeByOthers(() => { fs.mkdirSync(at("orca-others")); });

    fs.mkdirSync(at("orca-others"), { recursive: true });
    fs.writeFileSync(join(at("orca-others"), "orca-inner"), "x");
    fs.writeFileSync(at("plain"), "x");
    expect(() => fs.openSync(at("orca-missing"), "r")).toThrow(/ENOENT/u);
    expect(() => { fs.copyFileSync(join(box.root, "nope"), at("orca-failed-sync")); }).toThrow(/ENOENT/u);
    await expect(fs.promises.mkdir(join(at("orca-failed-promise"), "deep"))).rejects.toThrow(/ENOENT/u);
    await expect(promisify(fs.writeFile)(join(at("orca-failed-callback"), "deep"), "x")).rejects.toThrow(/ENOENT/u);
    expect(recorded()).toEqual([]);
  });

  it("keeps names, arity and results of the wrapped calls", () => {
    expect([fs.mkdirSync.name, fs.mkdir.length, fs.promises.mkdir.name]).toEqual(["mkdirSync", 3, "mkdir"]);
    expect(fs.mkdirSync(join(at("orca-result"), "a"), { recursive: true })).toBe(at("orca-result"));
  });
});

describe("temp ledger leaves another run's directory alone when this run only writes inside it", () => {
  const inside = (name: string): string => join(at("orca-others"), name);
  beforeEach(() => {
    madeByOthers(() => { fs.mkdirSync(at("orca-others")); });
    for (const name of ["r1", "r2", "r3"]) fs.writeFileSync(join(box.root, name), "x");
  });

  it("rename, in all three styles", async () => {
    fs.renameSync(join(box.root, "r1"), inside("r1"));
    await promisify(fs.rename)(join(box.root, "r2"), inside("r2"));
    await fs.promises.rename(join(box.root, "r3"), inside("r3"));
    expect(fs.readdirSync(at("orca-others"))).toEqual(["r1", "r2", "r3"]);
    expect(recorded()).toEqual([]);
  });

  it("mkdtemp, in all three styles", async () => {
    fs.mkdtempSync(inside("sync-"));
    fs.mkdtempDisposableSync(inside("sync-disposable-"));
    await promisify(fs.mkdtemp)(inside("callback-"));
    await fs.promises.mkdtemp(inside("promise-"));
    await fs.promises.mkdtempDisposable(inside("promise-disposable-"));
    expect(fs.readdirSync(at("orca-others"))).toHaveLength(5);
    expect(recorded()).toEqual([]);
  });

  it("every other creator", () => {
    fs.mkdirSync(join(inside("mkdir"), "deep"), { recursive: true });
    fs.writeFileSync(inside("write"), "x");
    fs.appendFileSync(inside("append"), "x");
    fs.closeSync(fs.openSync(inside("open"), "w"));
    fs.copyFileSync(source(), inside("copy"));
    fs.cpSync(source(), inside("cp"));
    fs.linkSync(source(), inside("link"));
    fs.symlinkSync(source(), inside("symlink"));
    new DatabaseSync(inside("sqlite")).close();
    expect(fs.readdirSync(at("orca-others"))).toHaveLength(9);
    expect(recorded()).toEqual([]);
  });

  it("still records a rename that replaces an entry directly in the shared directory, in all three styles", async () => {
    const targets = ["orca-r1", "orca-r2", "orca-r3"];
    madeByOthers(() => { for (const name of targets) fs.writeFileSync(at(name), "others"); });
    fs.renameSync(join(box.root, "r1"), at("orca-r1"));
    await promisify(fs.rename)(join(box.root, "r2"), at("orca-r2"));
    await fs.promises.rename(join(box.root, "r3"), at("orca-r3"));
    expect(recorded()).toEqual(targets);
  });
});

/** 账本换成目录：之后每次记账都写不进。 */
function breakWrites(): void {
  fs.rmSync(ledgerFileOf(box.runRoot));
  fs.mkdirSync(ledgerFileOf(box.runRoot));
}

describe("temp ledger leaves nothing behind when it cannot be written", () => {
  it("refuses to create the entry when the ledger is not writable, in all three styles", async () => {
    breakWrites();
    const problem = /ledger is not writable/u;
    expect(() => { fs.mkdirSync(at("orca-sync")); }).toThrow(problem);
    await expect(fs.promises.mkdir(at("orca-promise"))).rejects.toThrow(problem);
    expect(() => { fs.mkdir(at("orca-callback"), () => undefined); }).toThrow(problem);
    await expect(promisify(fs.mkdtemp)(at("orca-mkdtemp-"))).rejects.toThrow(problem);
    expect(fs.readdirSync(box.shared)).toEqual([]);
  });

  it("takes back the directory it just made when mkdtemp cannot be recorded, in every style", async () => {
    breakWrites();
    const problem = /ledger is not writable/u;
    expect(() => fs.mkdtempSync(at("orca-sync-"))).toThrow(problem);
    expect(() => fs.mkdtempSync(at("orca-buffer-"), "buffer")).toThrow(problem);
    expect(() => fs.mkdtempDisposableSync(at("orca-sync-disposable-"))).toThrow(problem);
    await expect(promisify(fs.mkdtemp)(at("orca-callback-"))).rejects.toThrow(problem);
    await expect(fs.promises.mkdtemp(at("orca-promise-"))).rejects.toThrow(problem);
    await expect(fs.promises.mkdtempDisposable(at("orca-promise-disposable-"))).rejects.toThrow(problem);
    expect(fs.readdirSync(box.shared)).toEqual([]);
  });

  it("reports both errors and deletes nothing when the directory cannot be taken back", () => {
    fs.mkdirSync(at("orca-not-empty"));
    fs.writeFileSync(join(at("orca-not-empty"), "keep"), "x");
    breakWrites();
    expect(() => { recordMade(at("orca-not-empty")); }).toThrow(/ledger is not writable.*could not be removed.*ENOTEMPTY/u);
    expect(fs.existsSync(join(at("orca-not-empty"), "keep"))).toBe(true);
  });

  it("creates nothing through any record-first call when the ledger is not writable", async () => {
    breakWrites();
    const problem = /ledger is not writable/u;
    const attempts: Readonly<Record<string, () => unknown>> = {
      write: () => { fs.writeFileSync(at("orca-write"), "x"); },
      append: () => { fs.appendFileSync(at("orca-append"), "x"); },
      open: () => fs.openSync(at("orca-open"), "w"),
      copy: () => { fs.copyFileSync(source(), at("orca-copy")); },
      cp: () => { fs.cpSync(source(), at("orca-cp")); },
      link: () => { fs.linkSync(source(), at("orca-link")); },
      symlink: () => { fs.symlinkSync(source(), at("orca-symlink")); },
      rename: () => { fs.renameSync(source(), at("orca-rename")); },
      sqlite: () => new DatabaseSync(at("orca-sqlite")),
      socket: () => createServer().listen(at("orca-socket")),
    };
    for (const [name, attempt] of Object.entries(attempts)) expect(attempt, name).toThrow(problem);
    const stream = fs.createWriteStream(at("orca-stream"));
    const streamErrors: unknown[] = await once(stream, "error");
    expect(String(streamErrors[0])).toMatch(problem);
    expect(fs.readdirSync(box.shared)).toEqual([]);
    expect(fs.existsSync(source())).toBe(true);
  });

});

describe("temp ledger never treats a broken ledger as no leaks", () => {
  it("reports an unwritable, missing or corrupt ledger when the run ends", () => {
    fs.appendFileSync(ledgerFileOf(box.runRoot), "add half-a-line\n");
    expect(() => closeTempLedger(box.runRoot)).toThrow(/ledger is corrupt .*line 1/u);
    fs.chmodSync(ledgerFileOf(box.runRoot), 0o400);
    expect(() => closeTempLedger(box.runRoot)).toThrow(/ledger is not writable/u);
    fs.rmSync(ledgerFileOf(box.runRoot));
    expect(() => closeTempLedger(box.runRoot)).toThrow(/ledger is not readable/u);
    fs.mkdirSync(ledgerFileOf(box.runRoot));
    expect(() => closeTempLedger(box.runRoot)).toThrow(/ledger is not readable/u);
  });

  it.each([
    { where: "inside a path", text: "add 1.0.1.1 %2Fs%2Forca-lea" },
    { where: "only before the newline", text: "add 1.0.1.1 %2Fs%2Forca-leaked" },
    { where: "inside a void", text: "add 1.0.1.1 %2Fs%2Forca-leaked\nvoid 1.0.1" },
  ])("reports a ledger whose last line was cut $where", ({ text }) => {
    fs.writeFileSync(ledgerFileOf(box.runRoot), text);
    expect(() => closeTempLedger(box.runRoot)).toThrow(/ledger is corrupt .*last line is cut off/u);
  });

  it("does not fail a process that outlives a run whose directory is already gone", () => {
    fs.rmSync(box.runRoot, { recursive: true });
    fs.mkdirSync(at("orca-late"));
    expect(fs.existsSync(at("orca-late"))).toBe(true);
  });
});

describe("temp ledger hand-over to child processes", () => {
  it("appends the preload to existing NODE_OPTIONS once and passes on every active run", () => {
    const first = ledgerEnvChanges((key) => (key === "NODE_OPTIONS" ? "--import=/x/probe.mjs" : undefined));
    expect(first["NODE_OPTIONS"]).toMatch(/^--import=\/x\/probe\.mjs "?--require=.*temp-ledger\.ts"?$/u);
    expect(decodeRuns(first[TEMP_LEDGER_ENV] ?? "").at(-1)).toEqual({ runRoot: box.runRoot, baseDirs: [box.shared] });
    expect(ledgerEnvChanges((key) => first[key])).toEqual({});
  });

  it("round-trips paths with separators and rejects a malformed value", () => {
    const runs = [{ runRoot: "/a;b/c,d %", baseDirs: ["/x y", "/z"] }];
    expect(decodeRuns(encodeRuns(runs))).toEqual(runs);
    expect(() => decodeRuns("/only-root")).toThrow(new RegExp(TEMP_LEDGER_ENV, "u"));
  });

  it.each([
    ["mkdir '/s/orca-a' && touch /s/orca-b;", ["/s/orca-a", "/s/orca-b"]],
    ["--dir=/s/orca-c", ["/s/orca-c"]],
    ["mkdir \"/s p/orca-d\"", ["/s p/orca-d"]],
    ["/s/orca-e", ["/s/orca-e"]],
  ])("finds the literal absolute paths in %s", (argument, paths) => {
    expect(literalPathsIn(argument)).toEqual(expect.arrayContaining(paths));
  });

  it("ignores variables, globs and relative paths in command text", () => {
    expect(literalPathsIn("mkdir /s/orca-$X /s/orca-* rel/s/orca-f")).toEqual([]);
  });
});

describe("temp ledger guards failed bindings, surviving partial outputs, and named node:fs imports", () => {
  it("voids a unix socket entry immediately when listen fails to bind", async () => {
    const server = createServer();
    const errorEvent = once(server, "error");
    server.listen(join(at("orca-missing-parent"), "sock"));
    await errorEvent;
    expect(recorded()).toEqual([]);
  });

  it("keeps a failed entry on the ledger when it already exists on disk, unless EEXIST", () => {
    const existingPending = beginCreate(at("orca-half-made"));
    fs.mkdirSync(at("orca-half-made"));
    voidFailed(existingPending, new Error("EIO"));

    const takenPending = beginCreate(at("orca-taken"));
    fs.mkdirSync(at("orca-taken"));
    voidFailed(takenPending, Object.assign(new Error("EEXIST"), { code: "EEXIST" }));

    const lines = fs.readFileSync(ledgerFileOf(box.runRoot), "utf8").trim().split("\n");
    expect(lines).not.toContain(`void ${existingPending[0]?.id ?? ""}`);
    expect(lines).toContain(`void ${takenPending[0]?.id ?? ""}`);
  });
});
