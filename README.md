# knowledge-base-skills

Claude Code marketplace with one plugin, `knowledge-base`: agent skills that read, write and answer from a git-backed team knowledge base (KB), indexed in a local Neo4j per KB.

- Every KB access goes through `knowledge-base:access-orchestrator`, which routes a request to read, write or answer.
- Each KB describes itself in a `kb-manifest.json` at its KB root; team skills named there wrap the plugin's generic skills.
- The contract every KB and skill follows: [`plugins/knowledge-base/contracts/knowledge-base.v1.md`](plugins/knowledge-base/contracts/knowledge-base.v1.md), with the manifest's JSON Schema [`kb-manifest.schema.json`](plugins/knowledge-base/contracts/kb-manifest.schema.json).

## Skills

| Skill | Role |
|---|---|
| `access-orchestrator` | entry point: routes a request to read, write or answer, to the KB's team skill or the generic one |
| `content-provider` | read: `fetch: kb <resources or paths>`, `explore: kb <question>` |
| `article-writer` | write: creates or updates a document as a pull request from a worktree |
| `answer-engine` | answer: answers a question from the KB with document paths as sources |
| `update-operator` | fast-forwards the read-only clone and reloads the index, for machine readers and the setup's index check; `content-provider` and `article-writer` run the same script, `kb-update`, themselves |
| `setup-operator` | one-time setup per project: read-only clone, Neo4j and MCP server in Docker, project settings |
| `start-operator` | after a reboot: starts Docker Desktop and the KB's existing Neo4j container, then reports whether the session's MCP server is usable or needs a reconnect; setup-operator uses the same start steps. Needed when Docker Desktop did not start at sign-in, or the container stayed stopped after Docker came back; a KB answer or explore that finds Neo4j not reachable names it, and the session then runs it and asks again |

[Bun](https://bun.sh) is required on every machine that uses a KB: every read and write first runs the plugin's update script with it, and stops when Bun is missing. Without Docker or Neo4j, reads still work from the read-only clone; exploring and answering need the KB index.

**Machine reads: `kb-fetch`.** A deterministic, index-only read for machine callers such as CRAFT, with no skill and no judgment. Run `bun <plugin dir>/scripts/kb-fetch.ts <item> [<item> ...]`, where each item is a resource name or a document path. It prints JSON on stdout and exits 0; on failure it prints one JSON error on stderr and exits 2 (config), 3 (index) or 4 (unresolved), or 1 (internal, an unexpected reader error). The caller runs `update-operator` first. See the contract section [Machine reads](plugins/knowledge-base/contracts/knowledge-base.v1.md#machine-reads).

## Install

In Claude Code:

```
/plugin marketplace add constellation-academy/knowledge-base-skills
/plugin install knowledge-base@knowledge-base-skills
```

Install [Bun](https://bun.sh) first, and the plugin next to your team's plugin. Then run `knowledge-base:setup-operator` once in the project that uses the KB.

## Upgrade to 2.0.0

2.0.0 is a breaking release: one Bun script now updates the KB, and the manual steps it replaces are gone. The KB contract stays at major 1, so a KB repository needs no change unless its manifest's `export.cmd` uses shell syntax, which is now refused.

1. Install [Bun](https://bun.sh) if `bun --version` fails.
2. Update the plugin.
3. Run `knowledge-base:setup-operator` once per project. `content-provider`, `article-writer` and `update-operator` need its new `Skill(knowledge-base:…)` rules: until the setup ran, these skills prompt in an interactive session and do not load in a headless session or a subagent in the default permission mode.

The setup also removes the rules earlier versions left in `.claude/settings.local.json` and no skill uses any more, among them `Bash(mv "<import>/kb-export.json.tmp" "<import>/kb-export.json")`, and their `PowerShell(…)` forms on Windows.

## Setup

`knowledge-base:setup-operator` asks for the URL of the repository that contains the KB and sets up, for that KB id:

- a read-only clone at `~/.kb/<kb id>/repo`, with the Neo4j data and import folders next to it;
- the Docker network `kb-<kb id>`, created with `--internal` (no route outside Docker), and the container `neo4j-<kb id>` (`neo4j:2026.06.0` with APOC limited to the procedures the plugin uses, file loads confined to the import folder, no published host ports, `--restart unless-stopped`); `cypher-shell` reaches it through `docker exec`;
- the MCP server `kb-<kb id>` in the project's local scope: `mcp/neo4j-cypher@sha256:b252997d16d37633a5a1b30e21ac0bf368b1c64e5895e4005313c84d77a05310` with `--read-only` and `--schema-sample-size 1000`, on the network `kb-<kb id>`;
- the project's `.claude/settings.local.json`: the env keys of the contract, a generated Neo4j password, a deny rule on that file, which stops the Read tool and plain `cat` but not every shell form (a compound command can still get past it), and allow rules for the commands the skills run to read, query and index the KB. The setup never reads the file itself: a script in a throwaway container merges its changes and prints no secret.

It ends by loading the index in a fresh session and checking it: the index holds the clone's commit with at least one document, the full-text index `kb_fulltext` is online, and an explore through the MCP server returns hits. The report says `index: ready`, or `not ready` with the check that failed and what to do; running the setup again repeats only what is missing and the checks.

It needs git, the Claude Code CLI, [Bun](https://bun.sh) and Docker: Docker Desktop on macOS and Windows (per-user or per-machine install), Docker Engine on Linux; other runtimes such as Colima, OrbStack, Rancher Desktop or Docker Engine inside WSL are not supported. A Docker Desktop that is installed but not running is started. Without Docker it sets up the clone only and lists the settings to add by hand: reads work from the files, exploring and answering need the index. An existing container or setting is reused; a container that lacks APOC, the import folder, the procedure allowlist or the internal network, or that publishes ports, is recreated on the same data only after you confirm; the question names the image change, the network change, the ports no longer published, the mounts kept, and the env keys carried over or dropped. An MCP registration `kb-<kb id>` that differs from the one the setup writes is replaced only after you confirm; the question shows both. Creating the project's `.claude` folder, when it is missing, always prompts: Claude Code protects that path. Run the setup in manual (default) permission mode. In auto mode it needs two allow rules in your user settings, `Edit(~/.kb/setup-fragment.json)` and `Bash(docker *)` (on Windows also `PowerShell(docker *)`): otherwise auto mode denies the fragment write or the settings merge, because they write permission rules into the project's own settings, and the setup then stops and names both ways. The docker rule also lets any session mount any host folder into a container without a prompt.

Not pre-allowed, so they prompt unless your own permission mode, rules or hooks allow them: `pr.pre_commit`, the writer's git commands (`remote get-url`, `ls-remote`, `check-ref-format`, `rev-parse --verify`, `worktree add` and `remove`, `status`, `add`, `diff --cached`, `commit`, `push`, `branch -D`), the pull request call (`gh --version`, `gh api …`, `az --version`, `az repos pr create …`), a companion change that is not Markdown, and start-operator's Docker commands (`docker version`, `docker ps`, `docker inspect`, `docker start`, `docker unpause`, `docker exec`, `docker logs`, starting Docker Desktop, `claude mcp get`). Each of them could be widened into a prompt-free file read, file write or program run. The KB folder `~/.kb/<kb id>/` is readable but not an additional working directory, so no permission mode edits it beyond the setup's narrow rules: Markdown documents in the writer's worktrees, and the writer's message files.

Two updates at once may both export and load; the load is one transaction, so the index stays consistent. An update that is killed outright (`SIGKILL`, on Windows any kill) can leave its export running and its export file behind: on macOS and Linux the next setup-operator run sweeps export files older than 30 minutes, and each of its removal commands prompts; on Windows remove `kb-export.*.json` and `kb-export.json` in the import folder by hand.

Accepted risk: one allow rule is wider than a literal command, since a `*` in a rule matches any text, inserted arguments included. The query rule `<NEO4J_SHELL> -d <database> --format plain -f /import/queries/*` lets a session that can write a `.cypher` file into `~/.kb/<kb id>/import/queries/` run any Cypher against the KB's own local store without a prompt; that store holds only the rebuildable index. Nothing leaves the machine that way: the store has no network route outside Docker, so `LOAD CSV` and APOC loads from a URL fail, APOC procedures outside the allowlist are not loaded, file loads stay in the import folder, and an inserted `-a <host>` reaches only containers on `kb-<kb id>`.

Accepted risk: the KB's export command runs without a prompt. Code merged to the KB's default branch therefore runs on every developer's machine at the next KB read; who may merge there is up to the KB's team. The update script also starts in the session's working directory, where Bun loads a `bunfig.toml` and the `preload` scripts it names.

## Local Neo4j without Docker

The setup supports Neo4j in Docker. For a Neo4j you run yourself, one instance per KB, configure:

- Neo4j `2026.06.0` with the APOC plugin installed; `CALL apoc.version()` returns a version.
- `apoc.import.file.enabled=true` in `apoc.conf`.
- The import directory (`server.directories.import`) set to the KB's import folder `~/.kb/<kb id>/import`, as an absolute path.
- The Bolt connector listening on `127.0.0.1` only, and no outbound network access for the Neo4j process (a firewall rule, or a network without a default route).
- `dbms.security.procedures.allowlist` set to the list in `plugins/knowledge-base/skills/setup-operator/scripts/neo4j.env`.
- The full-text index `kb_fulltext`: created by the plugin before the first load; `SHOW FULLTEXT INDEXES` lists it afterwards. The analyzer named in the KB's manifest must be available (`CALL db.index.fulltext.listAvailableAnalyzers()`).
- In the project's `.claude/settings.local.json` `env`:
  - `KB_PATH`: absolute path of the KB root in the read-only clone `~/.kb/<kb id>/repo`
  - `NEO4J_SHELL`: `cypher-shell -a <bolt address>`
  - `NEO4J_USERNAME`, `NEO4J_PASSWORD`, `NEO4J_DATABASE`
- In the same file's `permissions`: the deny rule `Read(/.claude/settings.local.json)`, and allow rules for the commands the skills run (the list in the setup skill, "Allow rules", with your `NEO4J_SHELL`); without them every query prompts.

## Development

```
bun install
bun test
claude plugin validate plugins/knowledge-base
```

CI runs `bun test` on Ubuntu for every pull request and every push to `main` (`.github/workflows/test.yml`), with Docker, pwsh and zsh, so the Neo4j tests and the Linux-only file-mode test run there.

## License

Proprietary, all rights reserved; see [LICENSE](LICENSE).
