import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN = join(import.meta.dir, "../plugins/knowledge-base");
const contract = readFileSync(join(PLUGIN, "contracts/knowledge-base.v1.md"), "utf8");
const provider = readFileSync(join(PLUGIN, "skills/content-provider/SKILL.md"), "utf8");
const updater = readFileSync(join(PLUGIN, "skills/update-operator/SKILL.md"), "utf8");

const section = (text: string, heading: string): string => {
  const start = text.indexOf(`\n${heading}\n`);
  if (start < 0) return "";
  const rest = text.slice(start + heading.length + 2);
  const next = rest.search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next);
};

const REPORT = [
  "kb: <kb>",
  "commit: <commit>[, offline: last fetched commit is <age> old]",
  "index: current | loaded | unavailable — <reason>",
  'docs: <docs, or "-" when the index is unavailable>',
];

describe("contract", () => {
  test("contract has Resolution and Machine reads sections", () => {
    const q = contract.indexOf("\n## Queries\n");
    const r = contract.indexOf("\n## Resolution\n");
    const m = contract.indexOf("\n## Machine reads\n");
    expect(q).toBeGreaterThan(-1);
    expect(r).toBeGreaterThan(q);
    expect(m).toBeGreaterThan(r);
  });

  test("resolution table has index and no-index columns for file, type, folder, path/, path", () => {
    const s = section(contract, "## Resolution");
    expect(s).toContain("| Item | Index available | Index unavailable |");
    for (const key of ['`{"file": p}` resource', '`{"type": [t, …]}` resource', '`{"folder": f}` resource', "document path ending in `/`", "other document path"]) {
      expect(s).toContain(`| ${key} |`);
    }
  });

  test("content-provider cites the contract table", () => {
    const s = section(provider, "## 2. fetch");
    expect(s).toContain('section "Resolution"');
    expect(s).not.toContain("| Item | Index available | Index unavailable |");
  });

  test("contract freezes the update-operator report", () => {
    const block = REPORT.join("\n");
    expect(contract).toContain(block);
    expect(updater).toContain(block);
  });

  test("contract allows an external machine reader to call update-operator", () => {
    const s = section(contract, "## Freshness");
    expect(s).not.toMatch(/Only the plugin's skills call `update-operator`\.\s*$/m);
    expect(s).toContain('a machine reader that follows the section "Machine reads"');
    expect(contract).not.toContain("(fetch and index) is internal");
  });
});


describe("one script updates the KB", () => {
  const read = (path: string) => readFileSync(join(PLUGIN, path), "utf8");
  const setup = read("skills/setup-operator/SKILL.md");
  const runtime = read("skills/update-operator/runtime.md");
  const writer = read("skills/article-writer/SKILL.md");
  const readme = read("../../README.md");
  const rules = setup.slice(setup.indexOf("### Allow rules"), setup.indexOf("\n## 5.", setup.indexOf("### Allow rules")));
  const codeBlock = (text: string) => text.slice(text.indexOf("```\n") + 4, text.indexOf("```", text.indexOf("```\n") + 4));
  const ruleBlock = codeBlock(rules);
  const removeList = setup.slice(setup.indexOf("- Earlier setups added rules"), setup.indexOf("- Accepted risk, the query wildcard"));
  const loadCheck = setup.slice(setup.indexOf("1. **Load.**"), setup.indexOf("2. **Full-text index"));
  const CALL = 'bun "${CLAUDE_PLUGIN_ROOT}/scripts/kb-update.ts"';
  const RETIRED = [
    'Bash(git -C "<clone>" fetch --quiet origin)',
    'Bash(git -C "<clone>" merge --ff-only --quiet origin/<default>)',
    'Bash(git -C "<clone>" log -1 --format=%cr HEAD)',
    'Bash(mktemp -u "<import>/kb-export.XXXXXXXXXXXX")',
    'Bash(chmod 644 "<import>"/kb-export.????????????.json)',
    'PowerShell(git -C "<clone>" fetch --quiet origin)',
    'PowerShell(git -C "<clone>" merge --ff-only --quiet origin/<default>)',
    'PowerShell(git -C "<clone>" log -1 --format=%cr HEAD)',
    "PowerShell([guid]::NewGuid().ToString('N').Substring(0,12))",
    "Edit(~/.kb/<kb>/import/queries/*.cypher)",
  ];

  for (const [name, text] of [["update-operator", updater], ["content-provider", provider], ["article-writer", writer]] as const)
    test(`${name} runs the script and may run only it`, () => {
      const front = text.slice(0, text.indexOf("\n---", 4));
      expect(front).toContain(`allowed-tools:\n  - Bash(${CALL})\n  - PowerShell(${CALL})`);
      expect(front.match(/^  - /gm)).toHaveLength(2);
      expect(text).toContain(CALL);
      expect(text).toContain("Bun is not installed. Run knowledge-base:setup-operator.");
      expect(ruleBlock).toContain(`Skill(knowledge-base:${name})`);
    });

  test("the manual procedure is gone", () => {
    for (const t of [updater, runtime, provider, writer]) expect(t).not.toMatch(/mktemp|chmod|fetch --quiet|merge --ff-only|run id/);
    expect(runtime).not.toContain("## Reload");
    expect(section(runtime, "## Run a query")).not.toMatch(/\| `(load|fulltext)` \|/);
    for (const t of [setup, readme, contract]) expect(t).not.toMatch(/step 6\.\d of update-operator|update-operator's steps? [26]\.|one-session grant|run id command/);
  });

  test("setup removes the rules only the manual procedure used", () => {
    for (const r of RETIRED) {
      expect(removeList).toContain(r);
      expect(ruleBlock).not.toContain(r);
    }
  });

  test("setup needs Bun, and its load session needs no grant", () => {
    expect(setup).toContain("`bun --version`");
    expect(setup).toContain("setup-operator needs git, the claude CLI and bun on PATH.");
    expect(loadCheck).toContain('claude -p "Use the knowledge-base:update-operator skill and reply with its report block only"\n');
    expect(loadCheck).not.toContain("--allowedTools");
  });

  test("setup tells the developer to repair a clone that cannot fast-forward", () => {
    expect(loadCheck).toContain("`cannot fast-forward`");
    expect(loadCheck).toContain("repair the clone <clone> yourself");
    expect(loadCheck).toContain("index.lock");
  });

  test("setup and README name the accepted risks of the script", () => {
    for (const t of [rules, readme]) {
      expect(t).toMatch(/export.*without a prompt/);
      expect(t).toContain("bunfig.toml");
    }
  });

  test("the contract names the script, Bun and how export.cmd is started", () => {
    expect(section(contract, "## Freshness")).toContain("`kb-update`");
    expect(section(contract, "## Freshness")).toMatch(/needs Bun/);
    expect(section(contract, "## Queries")).toContain("`kb-update.ts`");
    const m = section(contract, "## Manifest");
    expect(m).toContain("started directly, without a shell");
    expect(m).toContain("8 minutes");
  });

  test("the contract keeps one export file per run, and parallel runs safe", () => {
    expect(section(contract, "## Local layout")).toContain("`~/.kb/<kb id>/import/kb-export.<run id>.json`");
    expect(section(contract, "## Freshness")).toMatch(/both export and load/);
  });

  test("the sweep is named as macOS and Linux only, with the Windows case", () => {
    for (const t of [section(contract, "## Local layout"), loadCheck, readme]) {
      expect(t).toMatch(/on macOS and Linux/i);
      expect(t).toMatch(/on Windows.*by hand/i);
    }
    for (const c of ['"kb-export.*.json"', '"*.json.tmp"', '"kb-export.json"']) expect(loadCheck).toContain(`find "<import>" -maxdepth 1 -name ${c} -mmin +30 -delete`);
    expect(loadCheck).toMatch(/Each command prompts/);
  });

  test("load.cypher loads the file named by the parameter $file, never a fixed export file", () => {
    const loadCypher = read("cypher/load.cypher");
    expect(loadCypher).toContain("CALL apoc.load.json($file) YIELD value");
    expect(loadCypher).not.toContain("kb-export.json");
  });

  test("version 2.0.0, and README names Bun as required and asks for one setup run after the upgrade", () => {
    expect(JSON.parse(read(".claude-plugin/plugin.json")).version).toBe("2.0.0");
    expect(readme).toContain("[Bun](https://bun.sh) is required on every machine that uses a KB");
    expect(readme).toContain("## Upgrade to 2.0.0");
    expect(readme).toContain("Run `knowledge-base:setup-operator` once per project");
  });

  test("setup removes the 1.2.4 rules no 1.2.5 command uses, in their Bash and PowerShell forms", () => {
    const legacy = ['chmod 644 "<import>/kb-export.json.tmp"', 'rm "<import>/kb-export.json"', 'mv "<import>/kb-export.json.tmp" "<import>/kb-export.json"'];
    for (const c of legacy) {
      expect(removeList).toContain(`Bash(${c})`);
      expect(removeList).toContain(`PowerShell(${c})`);
      expect(ruleBlock).not.toContain(c);
    }
  });

  test("setup removes every reload lock and export rule an earlier commit of this version wrote, Windows copies included", () => {
    for (const r of [
      'Bash(mkdir "<import>/reload.lock/*")',
      'Bash(rmdir "<import>/reload.lock/*")',
      'Bash(find "<import>/reload.lock" -maxdepth 0 -mmin +10)',
      'Bash(find "<import>/reload.lock" -maxdepth 0 -mmin +30)',
      'Bash(find "<import>/reload.lock/*" -maxdepth 0 -mmin +30)',
      "Bash(mktemp -u XXXXXXXXXXXX)",
      'Bash(chmod 644 "<import>/kb-export.json")',
      'Bash(chmod 644 "<import>/kb-export.*.json.tmp")',
      'Bash(mv "<import>/kb-export.*.json.tmp" "<import>/kb-export.json")',
      'PowerShell(mkdir "<import>/reload.lock/*")',
      'PowerShell(rmdir "<import>/reload.lock/*")',
      'PowerShell(chmod 644 "<import>/kb-export.json")',
      'PowerShell(chmod 644 "<import>/kb-export.*.json.tmp")',
      'PowerShell(mv "<import>/kb-export.*.json.tmp" "<import>/kb-export.json")',
      'PowerShell((Get-Item "<import>/reload.lock").LastWriteTime.AddMinutes(10) -lt (Get-Date))',
      'PowerShell((Get-Item "<import>/reload.lock/*").LastWriteTime.AddMinutes(30) -lt (Get-Date))',
    ]) expect(removeList).toContain(r);
    for (const line of codeBlock(removeList).split("\n").map((l) => l.trim()).filter(Boolean)) expect(ruleBlock.split("\n"), line).not.toContain(line);
  });

  test("README's development section names the CI workflow", () => {
    expect(section(readme, "## Development")).toContain(".github/workflows/test.yml");
  });
});
