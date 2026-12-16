import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const setup = await Bun.file(join(import.meta.dir, "../plugins/knowledge-base/skills/setup-operator/SKILL.md")).text();

const sweepCommands = () =>
  [...setup.slice(setup.indexOf("1. **Load.**"), setup.indexOf("2. **Full-text index")).matchAll(/```\n([\s\S]*?)```/g)]
    .map((m) => m[1].trim())
    .filter((c) => c.startsWith("find "));

let IMPORT = "";

const run = (cmd: string) => Bun.spawnSync(["bash", "-c", cmd.replaceAll("<import>", IMPORT)]).exitCode;

const age = (path: string, seconds: number) => {
  const t = Date.now() / 1000 - seconds;
  utimesSync(path, t, t);
};

beforeEach(() => {
  IMPORT = mkdtempSync(join(tmpdir(), "kb-reload-"));
});

afterEach(() => rmSync(IMPORT, { recursive: true, force: true }));

describe("setup-operator's sweep in bash", () => {
  test("removes run exports, 1.2.4 temp exports and the 1.2.4 shared export older than 30 minutes, and nothing younger or else", () => {
    for (const n of ["kb-export.aaaaaaaaaaaa.json", "kb-export.json.tmp", "kb-export.json", "other.json"]) {
      writeFileSync(join(IMPORT, n), "{}");
      age(join(IMPORT, n), 31 * 60);
    }
    writeFileSync(join(IMPORT, "kb-export.bbbbbbbbbbbb.json"), "{}");
    expect(sweepCommands()).toHaveLength(3);
    for (const c of sweepCommands()) expect(run(c)).toBe(0);
    expect(readdirSync(IMPORT).sort()).toEqual(["kb-export.bbbbbbbbbbbb.json", "other.json"]);
  });

  test("keeps a 1.2.4 shared export younger than 30 minutes", () => {
    writeFileSync(join(IMPORT, "kb-export.json"), "{}");
    age(join(IMPORT, "kb-export.json"), 29 * 60);
    for (const c of sweepCommands()) run(c);
    expect(readdirSync(IMPORT)).toEqual(["kb-export.json"]);
  });
});
