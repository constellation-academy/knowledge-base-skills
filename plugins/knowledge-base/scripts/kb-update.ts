#!/usr/bin/env bun
// kb-update: brings the read-only KB clone and its local index up to date (contract: "Freshness").
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { FetchError, loadConfig, runQuery, type Cfg } from "./kb-fetch";

export type Env = Record<string, string | undefined>;
export type Limits = { fetchMs: number; mergeMs: number; retryMs: number; queryMs: number; exportMs: number; totalMs: number };
export type Child = { code: number | null; timedOut: boolean; stdout: string; firstError: string };

const LIMITS: Limits = { fetchMs: 30_000, mergeMs: 120_000, retryMs: 15_000, queryMs: 30_000, exportMs: 480_000, totalMs: 570_000 };
const KILL_AFTER_MS = 2_000;
const SETUP = "run knowledge-base:setup-operator";
const KEPT = "the previous index is kept";
const CYPHER = join(import.meta.dir, "../cypher");
const NOT_RUNNING = /is not running|is paused|docker daemon|docker API|connection refused|unable to connect/i;

class Stop extends Error {}
class Unavailable extends Error {}

type Kb = { kb: string; defaultBranch: string; kbPath: string; clone: string };
type Run = { env: Env; limits: Limits; left: () => number };

const firstLine = (s: string) => s.split("\n").map((l) => l.trim()).find(Boolean) ?? "";

const running = new Map<ChildProcess, Promise<unknown>>();
const exportFiles = new Set<string>();

function signalTree(p: ChildProcess, signal: "SIGTERM" | "SIGKILL") {
  try {
    if (process.platform !== "win32") process.kill(-p.pid!, signal);
    else spawn("taskkill", ["/pid", String(p.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
  } catch {}
}

// git removes its lock files on SIGTERM but not on SIGKILL, so SIGKILL only follows for what is left.
async function endTree(p: ChildProcess, exited: Promise<unknown>) {
  signalTree(p, "SIGTERM");
  await Promise.race([exited, Bun.sleep(KILL_AFTER_MS)]);
  signalTree(p, "SIGKILL");
}

export async function stop() {
  await Promise.all([...running].map(([p, exited]) => endTree(p, exited)));
  for (const file of exportFiles) rmSync(file, { force: true });
}

export function runChild(argv: string[], o: { cwd?: string; env: Env; limitMs: number }): Promise<Child> {
  return new Promise((done, fail) => {
    const windows = process.platform === "win32";
    const p = spawn(argv[0], argv.slice(1), {
      cwd: o.cwd,
      env: o.env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: !windows,
      windowsHide: true,
    });
    const exited = new Promise<void>((r) => p.once("exit", () => r()).once("error", () => r()));
    running.set(p, exited);
    exited.then(() => running.delete(p));
    let stdout = "", stderr = "", timedOut = false;
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const finish = (code: number | null) => {
      clearTimeout(timer);
      p.stdout.destroy();
      p.stderr.destroy();
      done({ code, timedOut, stdout, firstError: firstLine(stderr) || `exit ${code}` });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      endTree(p, exited);
    }, Math.max(1, o.limitMs));
    p.on("error", (e) => {
      clearTimeout(timer);
      fail(new Error(`${argv[0]} cannot start: ${firstLine(e.message)}`));
    });
    // A surviving grandchild can keep the pipes open, so "close" may never come after "exit".
    p.on("exit", (code) => setTimeout(() => finish(code), 1000).unref());
    p.on("close", finish);
  });
}

const git = (run: Run, at: string, args: string[], limitMs = run.limits.queryMs) =>
  runChild(["git", "-C", at, ...args], { env: { ...run.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, limitMs: Math.min(limitMs, run.left()) });

async function gitText(run: Run, at: string, args: string[]): Promise<string> {
  const r = await git(run, at, args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.firstError}`);
  return r.stdout.trim();
}

function readManifest(kbPath: string): any | null {
  try {
    const m = JSON.parse(readFileSync(join(kbPath, "kb-manifest.json"), "utf8"));
    return typeof m?.kb === "string" && typeof m.default_branch === "string" ? m : null;
  } catch {
    return null;
  }
}

async function locate(run: Run): Promise<Kb> {
  const stop = (message: string) => new Stop(`${message} Run knowledge-base:setup-operator.`);
  if (!run.env.KB_PATH) throw stop("This project has no knowledge base: KB_PATH is unset.");
  const kbPath = resolvePath(run.env.KB_PATH);
  const manifest = readManifest(kbPath);
  if (!manifest) throw stop(`KB_PATH (${kbPath}) holds no valid kb-manifest.json.`);
  const { kb, default_branch: defaultBranch } = manifest;
  const top = await git(run, kbPath, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw stop(`KB_PATH (${kbPath}) is not inside a git repository.`);
  const clone = top.stdout.trim();
  if (basename(clone) !== "repo" || basename(dirname(clone)) !== kb) throw stop(`KB_PATH is not inside a read-only clone at a folder ${kb}/repo.`);
  const root = String(manifest.kb_root ?? ".").replace(/^\.\//, "").replace(/\/+$/, "") || ".";
  const prefix = await gitText(run, kbPath, ["rev-parse", "--show-prefix"]);
  if (prefix !== (root === "." ? "" : `${root}/`)) throw stop(`KB_PATH is not the KB root ${root} of the clone ${clone}.`);
  return { kb, defaultBranch, kbPath, clone };
}

async function fastForward(run: Run, kb: Kb): Promise<{ offline: boolean }> {
  const remote = `origin/${kb.defaultBranch}`;
  const branch = await git(run, kb.clone, ["symbolic-ref", "--short", "HEAD"]);
  const name = branch.code === 0 ? branch.stdout.trim() : "detached HEAD";
  if (name !== kb.defaultBranch)
    throw new Unavailable(`the read-only clone is not on ${kb.defaultBranch} (${name}), so its files may not match ${remote}; ${SETUP}`);
  let retryUntil = Date.now() + run.limits.retryMs;
  const retry = async () => Date.now() < retryUntil && (await Bun.sleep(250), true);
  let fetched: Child;
  do fetched = await git(run, kb.clone, ["fetch", "--quiet", "origin"], run.limits.fetchMs);
  while (fetched.code !== 0 && !fetched.timedOut && /lock/i.test(fetched.firstError) && (await retry()));
  // Another run may be merging in the same clone: it holds git's lock until its files are written.
  retryUntil = Date.now() + run.limits.retryMs;
  for (;;) {
    const merged = await git(run, kb.clone, ["merge", "--ff-only", "--quiet", remote], run.limits.mergeMs);
    if (merged.code === 0) break;
    const [at, target] = [await git(run, kb.clone, ["rev-parse", "HEAD"]), await git(run, kb.clone, ["rev-parse", remote])];
    if (target.code === 0 && at.stdout === target.stdout) break;
    const behind = (await git(run, kb.clone, ["merge-base", "--is-ancestor", "HEAD", remote])).code === 0;
    if (behind && !merged.timedOut && (await retry())) continue;
    const reason = merged.timedOut ? `git merge did not finish within ${Math.round(run.limits.mergeMs / 1000)} seconds` : merged.firstError;
    throw new Unavailable(`the read-only clone cannot fast-forward to ${remote}, so its files may not match it: ${reason}; ${SETUP}`);
  }
  return { offline: fetched.code !== 0 };
}

async function updateIndex(run: Run, kb: Kb, commit: string): Promise<{ index: string; docs: number }> {
  if (!run.env.NEO4J_SHELL || !run.env.NEO4J_DATABASE) throw new Unavailable(`no KB index is configured; ${SETUP}`);
  const manifest = readManifest(kb.kbPath);
  const importDir = join(dirname(kb.clone), "import");
  let cfg: Cfg;
  try {
    cfg = loadConfig(run.env);
  } catch (e) {
    throw new Unavailable((e as Error).message);
  }
  refreshQueries(join(importDir, "queries"));
  const id = { kb: kb.kb };
  const current = () => {
    const rows = query(run, cfg, "status", id);
    return rows.length === 1 && rows[0].sha === commit ? { index: "current", docs: rows[0].docs } : null;
  };
  const before = current();
  if (before) return before;
  query(run, cfg, "fulltext", { analyzer: manifest?.fulltext_analyzer ?? "standard-no-stop-words" });
  const file = `kb-export.${randomBytes(6).toString("hex")}.json`;
  const out = join(importDir, file);
  exportFiles.add(out);
  try {
    await runExport(run, kb, manifest?.export?.cmd, commit, out);
    let row: any;
    try {
      [row] = query(run, cfg, "load", { ...id, file });
    } catch (e) {
      if (!(e instanceof Unavailable)) throw e;
      let other = null;
      try {
        other = current();
      } catch {}
      if (other) return other;
      throw new Unavailable(`the load was refused: ${e.message}; ${KEPT}`);
    }
    if (row?.sha !== commit) throw new Unavailable(`the export stamped ${row?.sha}, not ${commit}`);
    return { index: "loaded", docs: row.docs };
  } finally {
    rmSync(out, { force: true });
    exportFiles.delete(out);
  }
}

function query(run: Run, cfg: Cfg, name: string, params: Record<string, string>): any[] {
  try {
    return runQuery(name, params, cfg, Math.min(run.limits.queryMs, run.left()));
  } catch (e) {
    if (!(e instanceof FetchError)) throw e;
    const reason = e.detail.replace(/^query \S+ failed: /, "");
    const hint = /No such container/i.test(reason) ? `; ${SETUP}` : NOT_RUNNING.test(reason) ? "; Neo4j is not reachable; run knowledge-base:start-operator" : "";
    throw new Unavailable(reason + hint);
  }
}

// Neo4j reads these files as another user, and a parallel run may be reading the old copy: set the mode, then rename.
function refreshQueries(dir: string) {
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o755);
    } catch {
      throw new Unavailable(`the query folder ${dir} could not be created`);
    }
  }
  for (const name of readdirSync(CYPHER).filter((f) => f.endsWith(".cypher"))) {
    const text = readFileSync(join(CYPHER, name), "utf8");
    const target = join(dir, name);
    if (existsSync(target) && readFileSync(target, "utf8") === text) continue;
    const tmp = join(dir, `${name}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, text);
      chmodSync(tmp, 0o644);
      renameSync(tmp, target);
    } catch {
      rmSync(tmp, { force: true });
      throw new Unavailable(`the query file ${name} could not be copied to ${dir}`);
    }
  }
}

export function exportArgv(cmd: string, ref: string, out: string): string[] {
  const shell = /[|&;<>$`\n\r]/.exec(cmd);
  if (shell) throw new Error(`export.cmd needs a shell (${JSON.stringify(shell[0])}); it is started without one`);
  if ((cmd.match(/"/g) ?? []).length % 2) throw new Error("export.cmd has an unclosed double quote");
  const words = cmd.match(/(?:[^\s"]|"[^"]*")+/g) ?? [];
  return words.map((w) => w.replaceAll('"', "").replaceAll("{ref}", () => ref).replaceAll("{out}", () => out));
}

async function runExport(run: Run, kb: Kb, cmd: unknown, commit: string, out: string) {
  let r: Child;
  try {
    const argv = exportArgv(String(cmd ?? ""), commit, out);
    if (!argv.length) throw new Error("the manifest has no export.cmd");
    r = await runChild(argv, { cwd: kb.clone, env: run.env, limitMs: Math.min(run.limits.exportMs, run.left()) });
  } catch (e) {
    throw new Unavailable(`the export failed: ${firstLine((e as Error).message)}; ${KEPT}`);
  }
  if (r.timedOut) throw new Unavailable(`the export did not finish within 8 minutes; ${KEPT}`);
  if (r.code !== 0) throw new Unavailable(`the export failed: ${r.firstError}; ${KEPT}`);
  if (!existsSync(out)) throw new Unavailable(`the export wrote no file; ${KEPT}`);
  chmodSync(out, 0o644);
}

export async function main(env: Env, limits: Partial<Limits> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const all = { ...LIMITS, ...limits };
  const end = Date.now() + all.totalMs;
  const run: Run = { env, limits: all, left: () => Math.max(5_000, end - Date.now()) };
  try {
    const kb = await locate(run);
    let age = "", index: string, docs = "-";
    try {
      if ((await fastForward(run, kb)).offline) age = (await gitText(run, kb.clone, ["log", "-1", "--format=%cr", "HEAD"])).replace(/ ago$/, "");
      const r = await updateIndex(run, kb, await gitText(run, kb.clone, ["rev-parse", "HEAD"]));
      [index, docs] = [r.index, String(r.docs)];
    } catch (e) {
      if (!(e instanceof Unavailable)) throw e;
      index = `unavailable — ${e.message}`;
    }
    const commit = await gitText(run, kb.clone, ["rev-parse", "HEAD"]);
    const offline = age && `, offline: last fetched commit is ${age} old`;
    return { code: 0, stdout: `kb: ${kb.kb}\ncommit: ${commit}${offline}\nindex: ${index}\ndocs: ${docs}\n`, stderr: "" };
  } catch (e) {
    if (e instanceof Stop) return { code: 0, stdout: `${e.message}\n`, stderr: "" };
    return { code: 1, stdout: "", stderr: `kb-update: ${firstLine(String((e as Error)?.message ?? e))}\n` };
  }
}

if (import.meta.main) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, async () => {
      await stop();
      process.exit(1);
    });
  const r = await main(process.env);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
