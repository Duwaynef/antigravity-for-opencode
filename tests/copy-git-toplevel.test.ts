import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { runAgy, setPhase1DepsForTests, AgyError } from "../src/agy-runner";
import { resolveGitToplevel, buildWorkspaceCopy } from "../src/agy-workspace";
import { phase1PermissiveStubs, installPhase1Stubs, restorePhase1Real } from "./phase1-stubs";

// Copy mode must copy the git toplevel of the effective dir, not the workspace
// root (which may be a non-git parent such as $HOME).

let base: string; // non-git parent = workspace root
let repo: string; // git repo inside it
let plain: string; // non-git dir inside it

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
}

beforeAll(() => {
  installPhase1Stubs();
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-toplevel-")));
  repo = path.join(base, "proj");
  mkdirSync(path.join(repo, "sub", "deep"), { recursive: true });
  writeFileSync(path.join(repo, "sub", "a.txt"), "x");
  git(repo, "init", "-q");
  plain = path.join(base, "plain");
  mkdirSync(plain);
});
afterAll(() => {
  restorePhase1Real();
  rmSync(base, { recursive: true, force: true });
});

function fakeSpawn() {
  return ((argv: string[]) => {
    const enc = new TextEncoder();
    const s = (t: string) => new ReadableStream({ start(c) { if (t) c.enqueue(enc.encode(t)); c.close(); } });
    return { stdout: s("ok\n"), stderr: s(""), stdin: { end() {} }, exited: Promise.resolve(0), kill() {} };
  }) as any;
}

async function run(dir: string | undefined) {
  const seen: Array<{ source: string; target?: string }> = [];
  const stubs = phase1PermissiveStubs();
  delete (stubs as any).resolveGitToplevel; // use the real resolver
  setPhase1DepsForTests({
    ...stubs,
    buildWorkspaceCopy: (async (source: string, o: any) => {
      seen.push({ source, target: o.target });
      return { taskId: "t", taskDir: source, repoDir: source, sourceRepo: source };
    }) as any,
  });
  try {
    await runAgy(
      { prompt: "x", workspace: "copy", mode: "review", ...(dir ? { dir } : {}), policy: { workspaceRoot: base, allowYolo: false } } as any,
      fakeSpawn()
    );
  } finally {
    setPhase1DepsForTests(phase1PermissiveStubs());
  }
  return seen;
}

describe("copy mode resolves the git toplevel of dir", () => {
  test("resolveGitToplevel: subdir -> toplevel, non-git -> undefined", () => {
    expect(resolveGitToplevel(path.join(repo, "sub", "deep"))).toBe(repo);
    expect(resolveGitToplevel(plain)).toBeUndefined();
  });

  test("dir is a subdir of a repo under a non-git root", async () => {
    const seen = await run(path.join(repo, "sub"));
    expect(seen).toEqual([{ source: repo, target: "sub" }]);
  });

  test("dir is the toplevel -> whole tree (no target)", async () => {
    const seen = await run(repo);
    expect(seen).toEqual([{ source: repo, target: undefined }]);
  });

  test("non-git dir -> clear WORKSPACE_COPY_FAILED, no copy attempted", async () => {
    const seen: unknown[] = [];
    let err: any;
    try {
      await run(plain);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AgyError);
    expect(err.code).toBe("WORKSPACE_COPY_FAILED");
    expect(String(err.message)).toContain("not inside a git work tree");
    expect(seen.length).toBe(0);
  });
});

describe("failed build_copy cleans up empty task dirs", () => {
  test("empty new dir under tmpRoot removed, pre-existing and non-empty kept", async () => {
    const tmpRoot = path.join(base, "agy-tmp");
    mkdirSync(path.join(tmpRoot, "old-empty"), { recursive: true });
    mkdirSync(path.join(tmpRoot, "keep"), { recursive: true });
    const spawnFn = ((argv: string[]) => {
      mkdirSync(path.join(tmpRoot, "new-empty"));
      mkdirSync(path.join(tmpRoot, "new-full"));
      writeFileSync(path.join(tmpRoot, "new-full", "meta.json"), "{}");
      const enc = new TextEncoder();
      const s = (t: string) => new ReadableStream({ start(c) { if (t) c.enqueue(enc.encode(t)); c.close(); } });
      return { stdout: s(""), stderr: s("boom"), stdin: { end() {} }, exited: Promise.resolve(1), kill() {} };
    }) as any;
    await expect(buildWorkspaceCopy(repo, { spawnFn, tmpRoot, env: { HOME: "/h" } })).rejects.toThrow(/build_copy exited/);
    expect(readdirSync(tmpRoot).sort()).toEqual(["keep", "new-full", "old-empty"]);
  });
});
