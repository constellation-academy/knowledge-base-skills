import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportArgv, main } from "../plugins/knowledge-base/scripts/kb-update";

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

  test("parallel updates all reach origin/main", async () => {
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 200; i++) writeFileSync(join(seed, `f${i}.md`), `${round}\n`);
      const sha = advance();
      const runs = await Promise.all(Array.from({ length: 4 }, () => main(env())));
      for (const r of runs) expect(r.stdout).toBe(`kb: fx\ncommit: ${sha}\n${NO_INDEX}\ndocs: -\n`);
    }
  });

  test("a merge that hits its limit leaves no lock, and the next run succeeds", async () => {
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    rmSync(clone, { recursive: true, force: true });
    git(root, "clone", "-q", "--filter=blob:none", `file://${origin}`, clone);
    const sha = advance();
    git(clone, "fetch", "-q", "origin");
    const slow = join(root, "slow");
    writeFileSync(slow, "");
    const pack = join(root, "upload-pack");
    writeFileSync(pack, `#!/bin/sh\n[ -e "${slow}" ] && sleep 60\nexec "${GIT}" upload-pack "$@"\n`);
    chmodSync(pack, 0o755);
    git(clone, "config", "remote.origin.uploadpack", `'${pack}'`);
    const r = await main(env(), { fetchMs: 500, mergeMs: 1000 });
    expect(r.stdout).toContain("so its files may not match it: git merge did not finish within 1 seconds; run knowledge-base:setup-operator");
    expect(existsSync(join(clone, ".git", "index.lock"))).toBe(false);
    rmSync(slow);
    expect((await main(env())).stdout).toContain(`commit: ${sha}\n${NO_INDEX}`);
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

describe("exportArgv", () => {
  test("splits without a shell; double quotes group", () => {
    expect(exportArgv("bun scripts/x.ts --ref {ref} --out {out}", "abc", "/a b/o.json")).toEqual(["bun", "scripts/x.ts", "--ref", "abc", "--out", "/a b/o.json"]);
    expect(exportArgv('"/opt/my tools/py" -I x.py --ref={ref} "{out}"', "abc", "/a b/o")).toEqual(["/opt/my tools/py", "-I", "x.py", "--ref=abc", "/a b/o"]);
  });
  test("refuses what needs a shell", () => {
    for (const c of ["|", "&", ";", "<", ">", "$", "`", "\n"]) expect(() => exportArgv(`bun x.ts {ref} {out} ${c} y`, "a", "b")).toThrow("export.cmd needs a shell");
    expect(() => exportArgv('bun "x.ts {ref} {out}', "a", "b")).toThrow("export.cmd has an unclosed double quote");
  });
});

describe("index", () => {
  const CYPHER = join(import.meta.dir, "../plugins/knowledge-base/cypher");
  const EXPORT = `const a = process.argv, out = a[a.indexOf("--out") + 1], ref = a[a.indexOf("--ref") + 1], mode = process.env.EXPORT_MODE;
if (mode === "partial") await Bun.write(out, "{");
if (mode === "hang" || mode === "partial") Bun.spawnSync(["sleep", "61.75"]);
if (mode === "fail") { await Bun.write(out, "{"); console.error("boom"); process.exit(3); }
if (mode !== "nofile") await Bun.write(out, JSON.stringify({ kb: "fx", sha: mode === "othersha" ? "f".repeat(40) : ref, docs: [{}, {}] }));
`;
  let imp: string, sha: string;
  const state = () => join(root, "state.json");
  const setManifest = (over: object) => {
    const p = join(seed, "kb-manifest.json");
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), ...over }));
    sha = advance();
  };
  const index = (over: Record<string, string | undefined> = {}) =>
    env({
      NEO4J_SHELL: `${process.execPath} ${join(import.meta.dir, "fixtures/kb-update/fake-shell.ts")}`,
      NEO4J_DATABASE: "neo4j",
      FAKE_STATE: state(),
      FAKE_LOG: join(root, "log"),
      FAKE_IMPORT: imp,
      ...over,
    });
  const setIndex = (at: string) => writeFileSync(state(), JSON.stringify({ kb: "fx", sha: at, docs: 2 }));
  const log = () => readFileSync(join(root, "log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const names = () => log().map((q) => q.name);
  const report = (line: string, docs: string | number = "-") => ({ code: 0, stderr: "", stdout: `kb: fx\ncommit: ${sha}\nindex: ${line}\ndocs: ${docs}\n` });
  const kept = (reason: string) => report(`unavailable — ${reason}; the previous index is kept`);

  beforeEach(() => {
    imp = join(root, "fx", "import");
    writeFileSync(join(seed, "export.ts"), EXPORT);
    setIndex(head());
    setManifest({ export: { cmd: `"${process.execPath}" export.ts --ref {ref} --out {out}`, placeholders: ["{ref}", "{out}"] } });
  });
  afterEach(() => {
    expect(readdirSync(imp)).toEqual(["queries"]);
    if (existsSync(join(root, "log"))) expect(readdirSync(join(imp, "queries")).sort()).toEqual(readdirSync(CYPHER).sort());
  });

  test("behind: loads the clone's commit", async () => {
    expect(await main(index())).toEqual(report("loaded", 2));
    expect(names()).toEqual(["status", "fulltext", "load"]);
    expect(log()[2].params.file).toMatch(/^kb-export\.[A-Za-z0-9]{12}\.json$/);
  });
  test("current: runs only status", async () => {
    setIndex(sha);
    expect(await main(index())).toEqual(report("current", 2));
    expect(names()).toEqual(["status"]);
  });
  test("empty store: loads", async () => {
    rmSync(state());
    expect(await main(index())).toEqual(report("loaded", 2));
  });
  test("missing and different query files are replaced", async () => {
    writeFileSync(join(imp, "queries", "load.cypher"), "old");
    await main(index());
    for (const f of readdirSync(CYPHER)) {
      expect(readFileSync(join(imp, "queries", f), "utf8")).toBe(readFileSync(join(CYPHER, f), "utf8"));
      expect(statSync(join(imp, "queries", f)).mode & 0o777).toBe(0o644);
    }
  });
  test("umask 077: the export and the query files stay readable for Neo4j", async () => {
    const old = process.umask(0o077);
    try {
      expect(await main(index())).toEqual(report("loaded", 2));
      expect(statSync(join(imp, "queries", "load.cypher")).mode & 0o777).toBe(0o644);
    } finally {
      process.umask(old);
    }
  });
  test("the analyzer comes from the manifest", async () => {
    await main(index());
    expect(log()[1].params).toEqual({ analyzer: "standard-no-stop-words" });
    setManifest({ fulltext_analyzer: "german" });
    await main(index());
    expect(log()[4].params).toEqual({ analyzer: "german" });
  });
  test("the export fails", async () => expect(await main(index({ EXPORT_MODE: "fail" }))).toEqual(kept("the export failed: boom")));
  test("the export writes no file", async () => expect(await main(index({ EXPORT_MODE: "nofile" }))).toEqual(kept("the export wrote no file")));
  test("the export stamps another commit", async () =>
    expect(await main(index({ EXPORT_MODE: "othersha" }))).toEqual(report(`unavailable — the export stamped ${"f".repeat(40)}, not ${sha}`)));
  test("the export cannot start, or needs a shell", async () => {
    setManifest({ export: { cmd: "no-such-runtime {ref} {out}" } });
    expect((await main(index())).stdout).toContain("index: unavailable — the export failed: no-such-runtime cannot start");
    setManifest({ export: { cmd: "bun export.ts {ref} {out} && true" } });
    expect((await main(index())).stdout).toContain("index: unavailable — the export failed: export.cmd needs a shell");
  });
  test("an export that hangs is ended with its children", async () => {
    const started = Date.now();
    expect(await main(index({ EXPORT_MODE: "hang" }), { exportMs: 500 })).toEqual(kept("the export did not finish within 8 minutes"));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(Bun.spawnSync(["pgrep", "-f", "sleep 61.75"]).stdout.toString()).toBe("");
  });
  test("a stopped script ends its export and removes the file", async () => {
    const script = join(import.meta.dir, "../plugins/knowledge-base/scripts/kb-update.ts");
    const sleeping = () => Bun.spawnSync(["pgrep", "-f", "sleep 61.75"]).stdout.toString();
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
      const p = Bun.spawn([process.execPath, script], { env: index({ EXPORT_MODE: "partial" }) as Record<string, string>, stdout: "pipe", stderr: "pipe" });
      for (let i = 0; i < 100 && !sleeping(); i++) await Bun.sleep(50);
      expect(readdirSync(imp)).toHaveLength(2);
      p.kill(signal);
      expect(await p.exited).not.toBe(0);
      expect(sleeping()).toBe("");
      expect(readdirSync(imp)).toEqual(["queries"]);
    }
  });
  test("a missing queries folder is created, readable for Neo4j", async () => {
    rmSync(join(imp, "queries"), { recursive: true });
    const old = process.umask(0o077);
    try {
      expect(await main(index())).toEqual(report("loaded", 2));
    } finally {
      process.umask(old);
    }
    expect(statSync(join(imp, "queries")).mode & 0o777).toBe(0o755);
  });
  test("a refused load keeps the index", async () =>
    expect(await main(index({ FAKE_FAIL_load: "refusing load: the export has no docs" }))).toEqual(kept("the load was refused: refusing load: the export has no docs")));
  test("a refused load is current when another run loaded the commit", async () => {
    expect(await main(index({ FAKE_LOAD_RACE: "1" }))).toEqual(report("current", 2));
    expect(names()).toEqual(["status", "fulltext", "load", "status"]);
  });
  test("Neo4j not reachable names start-operator, a missing container setup-operator", async () => {
    for (const reason of ["Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?", "Error response from daemon: container abc is not running", "Connection refused"])
      expect((await main(index({ FAKE_FAIL_status: reason }))).stdout).toContain(`${reason}; Neo4j is not reachable; run knowledge-base:start-operator\ndocs: -`);
    expect((await main(index({ FAKE_FAIL_status: "Error response from daemon: No such container: neo4j-fx" }))).stdout).toContain("neo4j-fx; run knowledge-base:setup-operator\ndocs: -");
  });
  test("a query that hangs ends at its limit", async () =>
    expect((await main(index({ FAKE_SLEEP_status: "20000" }), { queryMs: 2000 })).stdout).toContain("index: unavailable — query status did not finish within 2 seconds"));
});
