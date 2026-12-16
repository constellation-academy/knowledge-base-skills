---
name: update-operator
description: Use when the project's read-only knowledge base (KB) clone and its local Neo4j index must be brought up to date, typically before a machine reader runs kb-fetch, or when a KB setup checks its index. Operator: fast-forwards the clone, reloads the index when it is behind, and returns the fixed four-line report; changes nothing in the KB repository.
allowed-tools:
  - Bash(bun "${CLAUDE_PLUGIN_ROOT}/scripts/kb-update.ts")
  - PowerShell(bun "${CLAUDE_PLUGIN_ROOT}/scripts/kb-update.ts")
---

# Update the KB clone and index

One script brings the read-only clone to `origin/<default>` and the local Neo4j index to the clone's commit, then reports the state. It only fetches from the KB repository and edits no file in the clone. Anything that blocks the index is reported as `index: unavailable` with a reason, so a caller can still read the clone's files.

Run this command unchanged, with a timeout of 600000 ms:

```
bun "${CLAUDE_PLUGIN_ROOT}/scripts/kb-update.ts"
```

- It prints the four-line report (contract, section "Freshness"): return it unchanged, as the whole reply.
- It prints one other line: return that line and stop.
- `bun` is not found: return `Bun is not installed. Run knowledge-base:setup-operator.` and stop.
- It is denied or exits non-zero: follow "Denied or failed commands" in `runtime.md` next to this file.

The report, fixed by the contract (`../../contracts/knowledge-base.v1.md`, section "Freshness"):

```
kb: <kb>
commit: <commit>[, offline: last fetched commit is <age> old]
index: current | loaded | unavailable — <reason>
docs: <docs, or "-" when the index is unavailable>
```
