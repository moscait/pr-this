# Logic across history (LogicDistillery phase 5) — Joint design

Started Dec 3, 2026. This is the joint design for PR This's phase 5 of the
[LogicDistillery integration](logic-distillery.md#phased-plan) and LogicDistillery's ROADMAP item **P4: Distilled
logic over git history**. It says what each project builds, what they share, and what neither should duplicate.

## Status

| Milestone | Side | Status | Notes |
| --- | --- | --- | --- |
| Joint design (this page) | Both | Reviewed | Scope decided and LogicDistillery's review folded in; see [Decisions](#decisions-dec-3-2026) and [Review](#logicdistillery-review-dec-3-2026) |
| `rule_key` in RuleIR | LogicDistillery | Released (v0.1.6) | Stable rule identity, including overloads; a RuleIR schema bump |
| Shared contract: commit logic summary | LogicDistillery | Released (v0.1.7) | `commit-logic/1`, with a JSON Schema (LogicDistillery's `docs/COMMIT_LOGIC.md`); see [Shared contract](#shared-contract) |
| `commit_changes` query (moved rules, summary) | LogicDistillery | Released (v0.1.7) | Ask 1; PR This pins v0.1.7 in 1.1.0 |
| Logic index per commit | PR This | Done (unreleased) | `src/logic/history.ts`; hunks from `git diff-tree -p -U3` per LogicDistillery's clarification |
| Commit filter: rule changed, hide cosmetic-only | PR This | Done (unreleased) | Reuses the risk filter's scan window; `prThis.scan.*` settings |
| Rule history (from a rule card, or at the cursor) | PR This | Done (unreleased) | `src/logic/ruleHistory.ts`, the Logic History view; pins v0.1.9 for `previous_rule_key` (`commit-logic/2`) |
| Store per project and commit; CLI and MCP history queries | LogicDistillery | Released (v0.1.8) | P4, for LogicDistillery's own users; #29 also pins down hunks, the 300-file cap and undescribed files |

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
a whole was cosmetic. **LogicDistillery builds it**: the `commit_changes` query (Ask 1) returns it, and the CLI calls
the same Rust function natively, so the two tools' summaries agree because they run the same code, not by convention.
Proposed shape (schema version 1):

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
        { "rule_key": "method:Fees.lateFee(Invoice)", "qualified_name": "Fees.lateFee", "change": "modified" },
        { "rule_key": "method:Fees.waive(Invoice,String)", "qualified_name": "Fees.waive", "change": "removed" }
      ],
      "outside_rules": 1
    }
  ],
  "moved": [
    {
      "rule_key": "method:Fees.round(BigDecimal)",
      "qualified_name": "Fees.round",
      "from": "src/Fees.java",
      "to": "src/Money.java",
      "change": "unchanged"
    }
  ],
  "cosmetic": false,
  "complete": true
}
```

- `change` is `changed_rules`' value: `added`, `removed`, `modified`, `reformatted`.
- `rule_key` identifies a rule: its kind, qualified name and parameter types (arity when types are unknown), never
  line numbers. History matches rules by `rule_key`, not by qualified name, since today overloads are told apart by
  source order (`#2`, `#3`) and adding one above another would look like a removal and an addition. The exact key text
  above is illustrative; LogicDistillery defines it.
- A moved rule's `change` is `unchanged` or `modified`. A pure move is not a logic change; a move with a changed body
  is. A rule renamed in place (same body, new name) is **not** detected: it shows as `removed` plus `added`.
- `outside_rules` counts hunks not inside any rule, including imports and field declarations. A changed field
  initializer is a logic change (recorded for Java and C# from RuleIR schema 1.6), so such a file is not cosmetic.
- Files are ordered by path, rules by `rule_key`, and `moved` by `rule_key`; LogicDistillery's one function defines
  this order.
- `cosmetic` is true when every file LogicDistillery could describe has only `reformatted` rules and nothing outside
  rules, and no file was left undescribed. This is the same test as PR This's cosmetic-only risk shortcut.
- `complete` is false when a file in the commit couldn't be described: another language, a language turned off, too
  large, or excluded. A host must not present an incomplete summary as "no logic changed".
- Pseudocode is not stored in the summary. It is recomputed from the cached RuleIR when someone opens the change, so
  the index stays small.
- The summary is a pure function of (distiller version, the commit's files before and after). A new distiller version
  is a new summary; old ones are ignored, not migrated.

LogicDistillery publishes this schema (with a JSON Schema file). Its CLI and PR This both get the summary from the
same function, natively or through the WASM query.

### Which files a commit changed

`old_path` and the file list come from each host's git call, so the call is part of the contract:

```sh
git diff-tree -r -M --no-commit-id <first parent> <commit>
```

- Rename detection at git's default 50% similarity.
- Merge commits are compared with their **first parent** only. A root commit is compared with the empty tree.
- `diff-tree` is plumbing, so the user's diff settings (`diff.renames`, external diff tools) don't change the result.

### Asks of LogicDistillery

1. **`commit_changes`: `changed_rules` for a whole commit, returning the summary.** Per file, a rule moved to another
   file shows as `removed` in one and `added` in the other, which history would report as two logic changes. Only a
   query that sees both files can tell it was moved, and whether its logic changed on the way, so it must be one call.
   LogicDistillery's proposed shape:

   ```text
   query({ op: "commit_changes",
           files: [{ path, old_path?, language, before?, after?, hunks }],  // RuleIR; absent for added/deleted files
           undescribed?: [path, ...] })                                       // files not distilled -> complete: false
   -> { result: { summary: <commit-logic/1>,
                  files: [<per-file changed_rules report, with before/after pseudocode>] },
        text }
   ```

   Moves are matched across files by `rule_key` after the per-file comparison. Under the 300-file cap the request is
   tens of MB of RuleIR at most, which is acceptable.
2. **The commit logic summary schema**, as above, owned and versioned by LogicDistillery.
3. **`rule_key` in RuleIR, required for v1.** A RuleIR schema bump. If `changed_rules` also matches on it, the
   *Logic changes* card stops showing an existing overload as removed and added when a new one is inserted above it,
   which PR This gets in a 1.0.x by pinning the new release, ahead of phase 5.

## PR This side

### Logic index

`src/logic/history.ts` keeps one commit logic summary per (repository, commit, distiller version), as one JSON file in
`globalStorageUri/logic-history/`, capped at 20,000 commits with the oldest dropped first. It works like the risk
index. Summaries are small: names and change kinds, no code.

Building a summary for a commit:

1. The commit's changed files from `git diff-tree`, exactly as in
   [Which files a commit changed](#which-files-a-commit-changed).
2. Both sides' RuleIR through `RuleIrSource`, so blobs already distilled cost nothing.
3. `commit_changes` (Ask 1), passing files it didn't distill as `undescribed`. PR This stores the summary it returns.

Only languages turned on in `prThis.logicDistillery.languages` are described; other files make the summary incomplete.
Excluded and secret files are never read.

**As built (Dec 4, 2026).**

- Hunks come from `git diff-tree -r -M -p -U3 --no-ext-diff --no-textconv --no-color <first parent> <commit>`, as
  LogicDistillery's #29 specifies, rather than from the Change Lens's porcelain `git diff`, so `diff.algorithm` and
  similar user settings can't change a summary.
- Known difference: a UTF-16 file gets hunks from PR This's own line diff, while the CLI passes none (git calls it
  binary), so the two can differ in `reformatted` rules and `outside_rules` for such a file.
- Over 300 files: every path is undescribed and nothing is distilled, as in LogicDistillery's CLI.
- Undescribed: no language turned on, excluded or secret-like, a symlink or submodule on either side, under a directory
  LogicDistillery's CLI skips on either side (`.git`, `target`, `node_modules`, `.venv`, `venv`, `__pycache__`, `dist`,
  `build`, `.logic-distillery`, `.worktrees`, exact and case-sensitive) or named `LOGIC.distilled.md`, over 1 MB, not
  text, or failing to parse. A module that can't be downloaded or loaded fails the commit instead, so it is retried
  rather than recorded as incomplete.
- A summary is kept with the distiller version and the settings it depends on (the languages turned on and
  `prThis.excludeFromAI`); one built under other settings is ignored. The index stores the count of undescribed files,
  not their paths.
- Stored summaries are also keyed by schema (`COMMIT_LOGIC_SCHEMA` in `src/logic/modules.ts`): LogicDistillery v0.1.9
  brings `commit-logic/2` (`previous_rule_key`, for rule history across a parameter-type change) with the same distiller
  version, so summaries of another schema are rebuilt.
- A summary with no file to describe (an empty commit, or every file undescribed) is built locally in the same shape,
  without loading a module.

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
3. Build or read each commit's summary, and keep the commits where the rule (by `rule_key`, or through `moved`) was
   `added`, `modified` or `removed`, or moved with its body `modified`. A pure move is listed as a move, not a logic
   change.
4. Show them in a **Logic history** panel, newest first: date, author, subject, and the change kind. Expanding an entry
   shows the before/after pseudocode, recomputed from cached RuleIR, and opening it opens that commit in the Change
   Lens.

The panel says how far back it looked ("12 commits that changed Fees.java, back to Mar 2025") and never claims a rule
has no history.

**As built (Dec 4, 2026).**

- A view in the PR This sidebar rather than a webview panel: entries are short, and the pseudocode opens in VS Code's
  diff editor, before against after.
- The rule at the cursor: the file as it is in the editor is distilled, and LogicDistillery's `changed_rules` against
  nothing lists every rule with its `rule_key` and lines; the innermost rule containing the cursor is taken. PR This
  never builds a `rule_key` itself.
- `git log --follow --no-merges` lists the file's commits from HEAD (or the change's newer side, from a rule card).
  Merges are skipped so a change made on a branch is shown at the commit that made it, not again at the merge.
- A move continues the walk in the file the rule came from, from the commit before the move; `previous_rule_key`
  continues it under the rule's earlier key. The walk stops at the commit that added the rule.
- The shared test repository: `scripts/commit-logic-fixture.sh <dir>` builds it with fixed authors and dates, so its
  commit ids are the same everywhere. `src/test/fixture.test.ts` checks every commit's summary and four rule histories
  on it; `PR_THIS_SUMMARIES_OUT=<file> npm test` writes PR This's summaries to a file to compare with LogicDistillery's
  CLI.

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

PR This doesn't need any of this to ship phase 5. It needs Asks 1–3, and could use the CLI's queries as a
reference implementation for tests: the same commits must give the same summaries.

## Security and privacy

- Everything is local. History reads git objects that are already on the machine; nothing is downloaded beyond the
  LogicDistillery modules already in use.
- The index holds file paths, rule names and change kinds, which reveal less than the explanation cache. It is cleared
  with **Clear Explanation Cache**.
- `git log --follow` and `git diff-tree` take paths after `--` and commit ids validated as hex, like the rest of PR
  This's git calls.

## Testing

- A shared script builds the test repository: a modified rule, a reformat (cosmetic), a rule moved between files
  (unchanged, and modified), an overload inserted above an existing one, a changed field initializer, a file in a
  language turned off (`complete: false`), a rename, and a merge commit. PR This writes it and LogicDistillery's tests
  use it too.
- Agreement with LogicDistillery: the same repository summarized by PR This and by the CLI gives byte-identical
  summaries (once P4 ships). Since both call the same function, this mainly checks that the two hosts read git the same
  way.
- Filter: rule patterns, hide cosmetic-only, the scan window, combined with the risk filter.
- Rule history: renames followed, moved rules followed, the 100-commit limit, the cursor lookup.

## Decisions (Dec 3, 2026)

1. **First cut:** the logic index and the two filter entries, then rule history.
2. **After 1.0.0.** Phase 5 waits for LogicDistillery's Asks 1–3, so moved rules and overloads are right from the
   start.
3. **`prThis.riskScan.*` becomes `prThis.scan.*`**, with the old names migrated, when the logic filters land.
4. **LogicDistillery's four schema changes are accepted** (see [Review](#logicdistillery-review-dec-3-2026)).

## LogicDistillery review (Dec 3, 2026)

LogicDistillery agreed with the split and found Ask 1 feasible as one query. Its four schema changes, all accepted and
written into the contract above:

1. **LogicDistillery builds the summary itself** (`commit_changes`, and the same function in its CLI), so the hosts
   agree by construction rather than by convention.
2. **`rule_key` is required in v1**, because overloads are matched by source order today.
3. **`moved` carries a change kind**, `unchanged` or `modified`; renames in place are documented as not detected.
4. **The git call is part of the contract**: `git diff-tree -r -M --no-commit-id`, first parent, 50% similarity; and
   `outside_rules` is defined.

PR This confirmed the `git diff-tree` options (its Change Lens already compares a commit with its first parent using
`-M` at the default threshold) and will provide the shared test repository script.

LogicDistillery's order: `rule_key` and `commit_changes` first, then its own history CLI and MCP queries. Neither is
started; LogicDistillery's scope is its user's decision.
