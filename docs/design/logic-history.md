# Logic across history (LogicDistillery phase 5) — Joint design

Started Dec 3, 2026. This is the joint design for PR This's phase 5 of the
[LogicDistillery integration](logic-distillery.md#phased-plan) and LogicDistillery's ROADMAP item **P4: Distilled
logic over git history**. It says what each project builds, what they share, and what neither should duplicate.

## Status

| Milestone | Side | Status | Notes |
| --- | --- | --- | --- |
| Joint design (this page) | Both | Draft | Scope decided (see [Decisions](#decisions-dec-3-2026)); waiting for LogicDistillery's review |
| Shared contract: commit logic summary | LogicDistillery | Not started | A versioned JSON shape; see [Shared contract](#shared-contract) |
| `changed_rules` across a whole commit (moved rules) | LogicDistillery | Not started | Ask 1 |
| Logic index per commit | PR This | Not started | Like the risk index; local and free |
| Commit filter: rule changed, hide cosmetic-only | PR This | Not started | Reuses the risk filter's scan window |
| Rule history (from a rule card, or at the cursor) | PR This | Not started | |
| Store per project and commit; CLI and MCP history queries | LogicDistillery | Not started | P4, for LogicDistillery's own users |

## Summary

Today both tools answer "what did this change do to the logic?" for one change at a time. Phase 5 asks the same
question across many commits:

- **Which commits changed the logic of this rule?** Not "touched the file": changed what the rule does, skipping
  reformatting, comments and moves.
- **Which commits in this list changed logic at all, and which rules?** For filtering the Changes view the way the risk
  filter does.
- **How has a rule changed over time?** A rule's history, each entry with its before/after pseudocode.

Everything here is deterministic and local. No AI request is involved, so none of it needs a cost gate.

## What already exists

**PR This**

- RuleIR per (distiller version, language, git blob), shared by logic facts, metrics and callers (`RuleIrSource`). A
  version of a file is distilled once per machine.
- `changed_rules` per file, from the before and after RuleIR and the diff's hunks.
- The risk filter's machinery: a scan window over the newest or oldest n commits matching a filter, a background queue
  that yields to interactive work, a small persistent index per commit, and a Changes view that groups commits as
  they're rated.

**LogicDistillery**

- `distill` per file, and the WASM queries `changed_rules`, `callers`, `calls`, `find_concept`, `find_message`. The
  modules do no I/O.
- The CLI's checksum cache: `(repo_id, file_path, content_sha256, distiller_version)` in one SQLite database per user.
  It scans a directory, not a git history.

## Who does what

The rule for the split: **LogicDistillery decides what changed; each host decides where to look and what to keep.**

| Concern | Owner | Why |
| --- | --- | --- |
| What counts as a rule, and whether two versions of it differ in logic | LogicDistillery | Already the case for `changed_rules`. Both tools must agree, so there is exactly one implementation. |
| Rule identity across a commit (moved between files, renamed file) | LogicDistillery | It needs every file's RuleIR at once; see Ask 1. |
| The shape of a commit's logic summary | LogicDistillery, as a versioned schema | So a summary PR This builds and one the CLI builds are the same data. |
| Reading git (trees, blobs, renames, log) | Each host | PR This already does it with `git`; the WASM modules can't. LogicDistillery's CLI needs its own for P4. |
| Storage | Each host | PR This can't open LogicDistillery's SQLite from the extension, and the CLI shouldn't depend on VS Code storage. Both caches are rebuildable, keyed by content, so duplication costs only disk space. |
| UI, filters, limits | PR This | |
| CLI and MCP queries over history | LogicDistillery | P4's own users (agents, scripts). |

The two stores never need to read each other. What must match is the *meaning*: given the same two commits, both tools
produce the same summary.

## Shared contract

### Commit logic summary

A commit's logic summary is what `changed_rules` says about every file the commit changes, plus whether the commit as
a whole was cosmetic. Proposed shape (schema version 1):

```json
{
  "schema": "commit-logic/1",
  "distiller_version": "1.5.0",
  "files": [
    {
      "path": "src/Fees.java",
      "old_path": null,
      "language": "java",
      "rules": [
        { "qualified_name": "Fees.lateFee", "change": "modified" },
        { "qualified_name": "Fees.waive", "change": "removed" }
      ],
      "outside_rules": 1
    }
  ],
  "moved": [{ "qualified_name": "Fees.round", "from": "src/Fees.java", "to": "src/Money.java" }],
  "cosmetic": false,
  "complete": true
}
```

- `change` is `changed_rules`' value: `added`, `removed`, `modified`, `reformatted`.
- `cosmetic` is true when every file LogicDistillery could describe has only `reformatted` rules and nothing outside
  rules, and no file was left undescribed. This is the same test as PR This's cosmetic-only risk shortcut.
- `complete` is false when a file in the commit couldn't be described: another language, a language turned off, too
  large, or excluded. A host must not present an incomplete summary as "no logic changed".
- Pseudocode is not stored in the summary. It is recomputed from the cached RuleIR when someone opens the change, so
  the index stays small.
- The summary is a pure function of (distiller version, the commit's files before and after). A new distiller version
  is a new summary; old ones are ignored, not migrated.

LogicDistillery would publish this schema (with a JSON Schema file) and its own CLI would emit it; PR This would
produce the same JSON from the WASM queries.

### Asks of LogicDistillery

1. **`changed_rules` for a whole commit.** A query that takes every changed file's before and after RuleIR and the
   hunks, and returns the per-file results plus `moved` rules. Per file, a rule moved to another file shows as
   `removed` in one and `added` in the other, which history would report as two logic changes. Only a query that sees
   both files can tell it was moved, and whether its logic changed on the way.
2. **The commit logic summary schema**, as above, owned and versioned by LogicDistillery.
3. **Optional:** a `rule_key` in RuleIR that stays the same when only a rule's line span changes, for example a hash
   of its kind and qualified name. History matches rules by qualified name today, which is enough to start.

## PR This side

### Logic index

`src/logic/history.ts` keeps one commit logic summary per (repository, commit, distiller version), as one JSON file in
`globalStorageUri/logic-history/`, capped at 20,000 commits with the oldest dropped first. It works like the risk
index. Summaries are small: names and change kinds, no code.

Building a summary for a commit:

1. The commit's changed files from `git diff-tree` (with rename detection), as the Change Lens does.
2. Both sides' RuleIR through `RuleIrSource`, so blobs already distilled cost nothing.
3. Commit-wide `changed_rules` (Ask 1), or per-file `changed_rules` until that ships.

Only languages turned on in `prThis.logicDistillery.languages` are described; other files make the summary incomplete.
Excluded and secret files are never read.

### Commit filter: logic

The filter picker gains two entries, combined with every existing filter like the risk filter:

- **Rule changed…**: a rule-name pattern, such as `*Fee*` or `Fees.lateFee`. It matches commits whose summary has a
  matching rule that was `added`, `removed` or `modified`.
- **Hide cosmetic-only commits**: drops commits whose summary is `cosmetic` and `complete`.

Like the risk filter, these need summaries for commits that may never have been opened, so they use the same scan
window: the newest or oldest n commits matching the rest of the filter (`prThis.riskScan.count` and `.order` become
`prThis.scan.count` and `.order`, with the old names migrated). The scan is local and free, so it never asks first. The
Changes view shows "Not scanned yet" and "Doesn't match" groups as it does for risk.

The cosmetic-only risk shortcut then reads the index instead of distilling again.

### Rule history

From a rule card's menu, or **PR This: Show Logic History** with the cursor in a function:

1. Find the rule: from the card, or by distilling the current file and taking the rule whose span contains the
   cursor.
2. List the commits that touched its file, following renames (`git log --follow`), up to 100.
3. Build or read each commit's summary, and keep the commits where the rule (by qualified name, or through `moved`)
   was `added`, `modified` or `removed`.
4. Show them in a **Logic history** panel, newest first: date, author, subject, and the change kind. Expanding an entry
   shows the before/after pseudocode, recomputed from cached RuleIR, and opening it opens that commit in the Change
   Lens.

The panel says how far back it looked ("12 commits that changed Fees.java, back to Mar 2025") and never claims a rule
has no history.

### Limits

- Summaries are built in the background on the shared queue, so interactive work goes first, and only for commits a
  filter or a history request needs.
- Per commit: the same 1 MB per-file limit as logic facts. Commits with more than 300 changed files are summarized as
  incomplete without distilling, since they are usually merges, vendoring or mass reformatting.
- Rule history: at most 100 commits of the file.

## LogicDistillery side (P4)

For its own CLI and MCP users, independent of PR This:

- Read git history itself (a git library or the `git` CLI) to get each commit's changed files and blobs, distilling
  through the existing checksum cache.
- Store commit logic summaries in the same SQLite cache, keyed by (repo id, commit, distiller version).
- Queries:
  - `distill history <rule>` / MCP `get_rule_history`: the commits that changed a rule's logic.
  - `distill diff <a> <b>` / MCP `compare_logic`: rules added, removed or changed between two commits or branches.

PR This doesn't need any of this to ship phase 5. It needs Asks 1 and 2, and could use the CLI's queries as a
reference implementation for tests: the same commits must give the same summaries.

## Security and privacy

- Everything is local. History reads git objects that are already on the machine; nothing is downloaded beyond the
  LogicDistillery modules already in use.
- The index holds file paths, rule names and change kinds, which reveal less than the explanation cache. It is cleared
  with **Clear Explanation Cache**.
- `git log --follow` and `git diff-tree` take paths after `--` and commit ids validated as hex, like the rest of PR
  This's git calls.

## Testing

- Summaries on a temporary repository: a modified rule, a reformat (cosmetic), a rule moved between files (`moved` once
  Ask 1 ships; `removed` plus `added` before), a file in a language turned off (`complete: false`), a rename.
- Agreement with LogicDistillery: the same repository summarized by PR This and by the CLI gives byte-identical
  summaries (once P4 ships).
- Filter: rule patterns, hide cosmetic-only, the scan window, combined with the risk filter.
- Rule history: renames followed, moved rules followed, the 100-commit limit, the cursor lookup.

## Decisions (Dec 3, 2026)

1. **First cut:** the logic index and the two filter entries, then rule history.
2. **After 1.0.0.** Phase 5 waits for LogicDistillery's Asks 1 and 2, so moved rules are right from the start.
3. **`prThis.riskScan.*` becomes `prThis.scan.*`**, with the old names migrated, when the logic filters land.

Still open: LogicDistillery's review of the split, the schema and Ask 1.
