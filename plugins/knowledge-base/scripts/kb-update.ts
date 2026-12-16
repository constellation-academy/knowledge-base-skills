#!/usr/bin/env bun
// kb-update: brings the read-only KB clone and its local index up to date (contract: "Freshness").
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";

export type Env = Record<string, string | undefined>;
export type Limits = { fetchMs: number; queryMs: number; exportMs: number; totalMs: number };
export type Child = { code: number | null; timedOut: boolean; stdout: string; firstError: string };

const LIMITS: Limits = { fetchMs: 30_000, queryMs: 30_000, exportMs: 480_000, totalMs: 570_000 };
const SETUP = "run knowledge-base:setup-operator";

class Stop extends Error {}
class Unavailable extends Error {}

type Kb = { kb: string; defaultBranch: string; kbPath: string; clone: string; manifest: any };
type Run = { env: Env; limits: Limits; left: () => number };

const firstLine = (s: string) => s.split("\n").map((l) => l.trim()).find(Boolean) ?? "";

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
      try {
        if (windows) spawn("taskkill", ["/pid", String(p.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
        else process.kill(-p.pid!, "SIGKILL");
      } catch {}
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
  runChild(["git", "-C", at, ...args], { env: { ...run.env, GIT_TERMINAL_PROMPT: "0" }, limitMs: Math.min(limitMs, run.left()) });

async function gitText(run: Run, at: string, args: string[]): Promise<string> {
  const r = await git(run, at, args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.firstError}`);
  return r.stdout.trim();
}

async function locate(run: Run): Promise<Kb> {
  const stop = (message: string) => new Stop(`${message} Run knowledge-base:setup-operator.`);
  if (!run.env.KB_PATH) throw stop("This project has no knowledge base: KB_PATH is unset.");
  const kbPath = resolvePath(run.env.KB_PATH);
  let manifest: any;
  try {
    manifest = JSON.parse(readFileSync(join(kbPath, "kb-manifest.json"), "utf8"));
  } catch {}
  if (typeof manifest?.kb !== "string" || typeof manifest.default_branch !== "string") throw stop(`KB_PATH (${kbPath}) holds no valid kb-manifest.json.`);
  const { kb, default_branch: defaultBranch } = manifest;
  const top = await git(run, kbPath, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw stop(`KB_PATH (${kbPath}) is not inside a git repository.`);
  const clone = top.stdout.trim();
  if (basename(clone) !== "repo" || basename(dirname(clone)) !== kb) throw stop(`KB_PATH is not inside a read-only clone at a folder ${kb}/repo.`);
  const root = String(manifest.kb_root ?? ".").replace(/^\.\//, "").replace(/\/+$/, "") || ".";
  const prefix = await gitText(run, kbPath, ["rev-parse", "--show-prefix"]);
  if (prefix !== (root === "." ? "" : `${root}/`)) throw stop(`KB_PATH is not the KB root ${root} of the clone ${clone}.`);
  return { kb, defaultBranch, kbPath, clone, manifest };
}

async function fastForward(run: Run, kb: Kb): Promise<{ offline: boolean }> {
  const remote = `origin/${kb.defaultBranch}`;
  const branch = await git(run, kb.clone, ["symbolic-ref", "--short", "HEAD"]);
  const name = branch.code === 0 ? branch.stdout.trim() : "detached HEAD";
  if (name !== kb.defaultBranch)
    throw new Unavailable(`the read-only clone is not on ${kb.defaultBranch} (${name}), so its files may not match ${remote}; ${SETUP}`);
  const fetched = await git(run, kb.clone, ["fetch", "--quiet", "origin"], run.limits.fetchMs);
  const merged = await git(run, kb.clone, ["merge", "--ff-only", "--quiet", remote]);
  if (merged.code !== 0) {
    const [at, target] = [await git(run, kb.clone, ["rev-parse", "HEAD"]), await git(run, kb.clone, ["rev-parse", remote])];
    if (target.code !== 0 || at.stdout !== target.stdout)
      throw new Unavailable(`the read-only clone cannot fast-forward to ${remote}, so its files may not match it: ${merged.firstError}; ${SETUP}`);
  }
  return { offline: fetched.code !== 0 };
}

async function updateIndex(run: Run, kb: Kb, commit: string): Promise<{ index: string; docs: number }> {
  if (!run.env.NEO4J_SHELL || !run.env.NEO4J_DATABASE) throw new Unavailable(`no KB index is configured; ${SETUP}`);
  throw new Error("not implemented");
}

export async function main(env: Env, limits: Partial<Limits> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const all = { ...LIMITS, ...limits };
  const end = Date.now() + all.totalMs;
  const run: Run = { env, limits: all, left: () => end - Date.now() };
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
  const r = await main(process.env);
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
