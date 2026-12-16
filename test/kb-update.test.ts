import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../plugins/knowledge-base/scripts/kb-update";

setDefaultTimeout(30_000);

const FIXTURE = join(import.meta.dir, "fixtures/kb-fetch/repo");
const NO_INDEX = "index: unavailable — no KB index is configured; run knowledge-base:setup-operator";
const SETUP = "Run knowledge-base:setup-operator.";
const GIT = Bun.which("git")!;

let root: string, origin: string, seed: string, clone: string;

const git = (cwd: string, ...args: string[]): string => {
  const r = Bun.spawnSync([GIT, "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const head = () => git(clone, "rev-parse", "HEAD");
const commit = (cwd: string, name: string): string => {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", name);
  return git(cwd, "rev-parse", "HEAD");
};
const advance = (): string => {
  const sha = commit(seed, `change-${Math.random().toString(36).slice(2)}.md`);
  git(seed, "push", "-q", "origin", "HEAD:main");
  return sha;
};

const makeKb = (kbRoot = ".") => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "kb update ")));
  origin = join(root, "origin.git");
  seed = join(root, "seed");
  clone = join(root, "fx", "repo");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", seed);
  const kb = join(seed, kbRoot);
  mkdirSync(kb, { recursive: true });
  cpSync(FIXTURE, kb, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(kb, "kb-manifest.json"), "utf8"));
  writeFileSync(join(kb, "kb-manifest.json"), JSON.stringify({ ...manifest, kb_root: kbRoot }));
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "first");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "HEAD:main");
  mkdirSync(join(root, "fx", "import", "queries"), { recursive: true });
  git(root, "clone", "-q", origin, clone);
};

const env = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => {
  const { KB_PATH, NEO4J_SHELL, NEO4J_DATABASE, NEO4J_USERNAME, NEO4J_PASSWORD, ...rest } = process.env;
  return { ...rest, KB_PATH: clone, ...over };
};

beforeEach(() => makeKb());
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("locate the KB", () => {
  const stops = async (over: Record<string, string | undefined>, message: string) =>
    expect(await main(env(over))).toEqual({ code: 0, stderr: "", stdout: `${message}\n` });

  test("KB_PATH unset", () => stops({ KB_PATH: undefined }, `This project has no knowledge base: KB_PATH is unset. ${SETUP}`));

  test("no manifest, and a manifest that is not JSON", async () => {
    const dir = join(root, "empty");
    mkdirSync(dir);
    await stops({ KB_PATH: dir }, `KB_PATH (${dir}) holds no valid kb-manifest.json. ${SETUP}`);
    writeFileSync(join(dir, "kb-manifest.json"), "{");
    await stops({ KB_PATH: dir }, `KB_PATH (${dir}) holds no valid kb-manifest.json. ${SETUP}`);
  });

  test("not inside a git repository", () => {
    const dir = join(root, "fx2");
    cpSync(FIXTURE, dir, { recursive: true });
    return stops({ KB_PATH: dir }, `KB_PATH (${dir}) is not inside a git repository. ${SETUP}`);
  });

  test("a working checkout outside <kb>/repo", () => stops({ KB_PATH: seed }, `KB_PATH is not inside a read-only clone at a folder fx/repo. ${SETUP}`));

  test("not the KB root of the clone", () => {
    const sub = join(clone, "notes");
    cpSync(join(clone, "kb-manifest.json"), join(sub, "kb-manifest.json"));
    return stops({ KB_PATH: sub }, `KB_PATH is not the KB root . of the clone ${clone}. ${SETUP}`);
  });

  test("a KB root in a subfolder, written with ./ and a trailing /", async () => {
    rmSync(root, { recursive: true, force: true });
    makeKb("./kb/");
    expect((await main(env({ KB_PATH: join(clone, "kb") }))).stdout).toContain(`commit: ${head()}\n`);
  });
});

describe("fast-forward", () => {
  test("fast-forwards and reports, without an index configured", async () => {
    const sha = advance();
    expect(await main(env())).toEqual({ code: 0, stderr: "", stdout: `kb: fx\ncommit: ${sha}\n${NO_INDEX}\ndocs: -\n` });
    expect(head()).toBe(sha);
  });

  test("offline keeps the commit and names its age", async () => {
    renameSync(origin, `${origin}.gone`);
    expect((await main(env())).stdout).toMatch(new RegExp(`^commit: ${head()}, offline: last fetched commit is \\S.* old$`, "m"));
  });

  test("a hanging remote counts as offline", async () => {
    git(clone, "remote", "set-url", "origin", "ssh://git@example.invalid/x.git");
    const started = Date.now();
    const r = await main(env({ GIT_SSH_COMMAND: "sleep 60 #" }), { fetchMs: 500 });
    expect(r.stdout).toContain(", offline: last fetched commit is ");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("a failed merge is ignored when the clone already holds origin/main", async () => {
    const sha = advance();
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nfor a in "$@"; do if [ "$a" = merge ]; then "${GIT}" "$@"; echo "fatal: Unable to create index.lock" >&2; exit 128; fi; done\nexec "${GIT}" "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    expect((await main(env({ PATH: `${bin}:${process.env.PATH}` }))).stdout).toContain(`commit: ${sha}\n${NO_INDEX}`);
  });

  test("a diverged clone names the failed fast-forward", async () => {
    const own = commit(clone, "own.md");
    advance();
    const { stdout } = await main(env());
    expect(stdout).toMatch(
      /^index: unavailable — the read-only clone cannot fast-forward to origin\/main, so its files may not match it: \S.*; run knowledge-base:setup-operator$/m,
    );
    expect(stdout).toContain(`commit: ${own}\n`);
  });

  test("another branch and a detached HEAD are named, and nothing is fetched", async () => {
    const before = head();
    advance();
    git(clone, "switch", "-qc", "other");
    expect((await main(env())).stdout).toContain(
      "index: unavailable — the read-only clone is not on main (other), so its files may not match origin/main; run knowledge-base:setup-operator",
    );
    git(clone, "switch", "-q", "--detach");
    expect((await main(env())).stdout).toContain("is not on main (detached HEAD)");
    expect(git(clone, "rev-parse", "origin/main")).toBe(before);
  });

  test("an unexpected error exits 1 with one line", async () => {
    const r = await main(env({ PATH: join(root, "nowhere") }));
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
  });
});
