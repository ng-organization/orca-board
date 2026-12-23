// @vitest-environment happy-dom
// 界面测试跑在 happy-dom 里：全局的 URL 等会被换掉，记账照样要装得上、认得出路径。
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL, URL as NodeURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeTempLedger, leaveTempLedger, openTempLedger } from "./temp-ledger.ts";

let root: string;
let runRoot: string;
let shared: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "temp-ledger-dom-")));
  runRoot = join(root, "run");
  shared = join(root, "shared");
  fs.mkdirSync(runRoot);
  fs.mkdirSync(shared);
  openTempLedger({ runRoot, baseDirs: [shared] });
});

afterEach(() => {
  leaveTempLedger(runRoot);
  fs.rmSync(root, { recursive: true, force: true });
});

const recorded = (): string[] => [...closeTempLedger(runRoot)].map((path) => basename(path)).sort();

describe("temp ledger in a browser-like test environment", () => {
  it("really runs with the global URL replaced", () => {
    expect(globalThis.URL).not.toBe(NodeURL);
  });

  it("records string and Buffer paths this process creates", async () => {
    fs.mkdirSync(join(shared, "orca-string"));
    fs.writeFileSync(Buffer.from(join(shared, "orca-buffer")), "x");
    fs.mkdtempSync(join(shared, "orca-made-"));
    await fs.promises.mkdir(join(shared, "orca-promise"));
    expect(recorded()).toEqual(["orca-buffer", expect.stringMatching(/^orca-made-/u), "orca-promise", "orca-string"]);
  });

  it("records file URLs made by node:url, in all three styles", async () => {
    const urlOf = (name: string): NodeURL => pathToFileURL(join(shared, name));
    fs.mkdirSync(urlOf("orca-url-sync"));
    await fs.promises.mkdir(urlOf("orca-url-promise"));
    await new Promise<void>((done, fail) => {
      fs.mkdir(urlOf("orca-url-callback"), (err) => { if (err === null) done(); else fail(err); });
    });
    expect(recorded()).toEqual(["orca-url-callback", "orca-url-promise", "orca-url-sync"]);
  });

  it("still voids calls that failed", () => {
    expect(() => { fs.copyFileSync(join(root, "nope"), join(shared, "orca-failed")); }).toThrow(/ENOENT/u);
    expect(recorded()).toEqual([]);
  });
});
