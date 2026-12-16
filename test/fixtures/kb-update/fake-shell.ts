// Fake cypher-shell with a one-row index kept in $FAKE_STATE.
// Env: FAKE_LOG (one JSON line per query), FAKE_IMPORT (stands for /import), FAKE_FAIL_<query>=<stderr line>,
// FAKE_SLEEP_<query>=<ms>, FAKE_LOAD_RACE=1 (another run loads the same export, this load is refused).
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const fail = (msg: string): never => {
  process.stderr.write(msg + "\n");
  process.exit(1);
};
const args = process.argv.slice(2);
const params: Record<string, any> = {};
let file = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-f") file = args[++i];
  else if (args[i] === "-P") {
    const [, k, v] = /^(\w+) => '(.*)'$/s.exec(args[++i]) ?? fail("ERR_BAD_PARAM");
    params[k] = JSON.parse(`"${v}"`);
  }
}
if (!existsSync(file)) fail(`ERR_NO_QUERY_FILE ${file}`);
const name = basename(file, ".cypher");
const env = process.env as Record<string, string>;
appendFileSync(env.FAKE_LOG, JSON.stringify({ name, params }) + "\n");
if (env[`FAKE_SLEEP_${name}`]) await Bun.sleep(Number(env[`FAKE_SLEEP_${name}`]));
if (env[`FAKE_FAIL_${name}`]) fail(env[`FAKE_FAIL_${name}`]);

const print = (row: unknown) => process.stdout.write(`json\n"${JSON.stringify(row).replace(/"/g, '\\"')}"\n`);
if (name === "status") print(existsSync(env.FAKE_STATE) ? JSON.parse(readFileSync(env.FAKE_STATE, "utf8")) : { kb: params.kb, empty: true });
else if (name === "load") {
  const path = join(env.FAKE_IMPORT, params.file);
  if (!existsSync(path) || !(statSync(path).mode & 0o004)) fail(`Cannot open file /import/${params.file} for reading`);
  const e = JSON.parse(readFileSync(path, "utf8"));
  const row = { kb: params.kb, sha: e.sha, docs: e.docs.length };
  writeFileSync(env.FAKE_STATE, JSON.stringify(row));
  if (env.FAKE_LOAD_RACE) fail("Node already exists with label `KBIndex`");
  print(row);
} else if (name !== "fulltext") fail(`ERR_UNKNOWN_QUERY ${name}`);
