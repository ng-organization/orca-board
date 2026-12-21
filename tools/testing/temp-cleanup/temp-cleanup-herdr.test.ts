import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildIsolatedStopEnv,
  discoverHerdrCoreSockets,
  stopHerdrCoreSessionsInRootSync,
  type DiscoveredHerdrSocket,
} from "./temp-cleanup-herdr.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

it("discovers isolated herdr-core sockets inside a run root and skips default, unsafe names, and symlinks", async () => {
  const root = await makeTempDir("orca-hc-scan-");
  const outside = await makeTempDir("orca-hc-out-");
  const fileRun = join(root, "run", "herdr-core");
  const fileState = join(root, "xdg", "state");
  const nestedRun = join(root, "tmp", "sub", "herdr-core");
  const outsideHerdr = join(outside, "herdr-core");

  await mkdir(fileRun, { recursive: true });
  await mkdir(fileState, { recursive: true });
  await mkdir(nestedRun, { recursive: true });
  await mkdir(outsideHerdr, { recursive: true });

  await writeFile(join(fileRun, "iso-alpha-1.sock"), "1234", "utf8");
  await writeFile(join(fileRun, "default.sock"), "9999", "utf8");
  await writeFile(join(fileRun, ".hidden.sock"), "8888", "utf8");
  await writeFile(join(nestedRun, "iso-nested-2.sock"), "5678", "utf8");
  await writeFile(join(outsideHerdr, "iso-outside.sock"), "7777", "utf8");
  await symlink(outside, join(root, "linked-outside"), "dir");

  const found = discoverHerdrCoreSockets(root);
  expect(found.map((s) => ({ session: s.session, rt: s.xdgRuntimeDir, state: s.xdgStateHome }))).toEqual([
    { session: "iso-alpha-1", rt: join(root, "run"), state: fileState },
    { session: "iso-nested-2", rt: join(root, "tmp", "sub"), state: null },
  ]);
});

it("invokes stopSession for every discovered socket and continues when one throws", async () => {
  const root = await makeTempDir("orca-hc-stop-");
  const herdrDir = join(root, "run", "herdr-core");
  await mkdir(herdrDir, { recursive: true });
  await writeFile(join(herdrDir, "sess-a.sock"), "1", "utf8");
  await writeFile(join(herdrDir, "sess-b.sock"), "2", "utf8");

  const stopped: DiscoveredHerdrSocket[] = [];
  const res = stopHerdrCoreSessionsInRootSync(root, {
    stopSession: (target) => {
      stopped.push(target);
      if (target.session === "sess-a") {
        throw new Error("simulated hc failure");
      }
    },
  });
  expect(res.map((s) => s.session)).toEqual(["sess-a", "sess-b"]);
  expect(stopped.map((s) => s.session)).toEqual(["sess-a", "sess-b"]);
});

it.each(["EIO", "EMFILE", "ENAMETOOLONG"])(
  "does not throw, warns on stderr and returns [] when the scan fails with %s",
  (code) => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const stopSession = vi.fn();
      const res = stopHerdrCoreSessionsInRootSync("/some/root", {
        discoverSockets: () => {
          throw Object.assign(new Error(`scan failed ${code}`), { code });
        },
        stopSession,
      });
      expect(res).toEqual([]);
      expect(stopSession).not.toHaveBeenCalled();
      expect(write.mock.calls.map((c) => String(c[0])).join("")).toContain(`scan failed ${code}`);
    } finally {
      write.mockRestore();
    }
  },
);

it("returns empty array for missing, null, or empty roots", () => {
  expect(stopHerdrCoreSessionsInRootSync(null)).toEqual([]);
  expect(stopHerdrCoreSessionsInRootSync("")).toEqual([]);
  expect(stopHerdrCoreSessionsInRootSync("/nonexistent-orca-hc-root-1102")).toEqual([]);
});

it("keeps XDG_STATE_HOME and HOME inside the isolated dir when the target has no state dir", () => {
  const target: DiscoveredHerdrSocket = {
    session: "iso-x",
    socketPath: "/iso/rt/herdr-core/iso-x.sock",
    xdgRuntimeDir: "/iso/rt",
    xdgStateHome: null,
  };
  const env = buildIsolatedStopEnv(target, { HOME: "/real/home", XDG_STATE_HOME: "/real/home/.local/state" });
  expect(env["XDG_STATE_HOME"]).toBe("/iso/rt/state");
  expect(env["HOME"]).toBe("/iso/rt");
  expect(env["HOME"]).not.toBe("/real/home");
});
