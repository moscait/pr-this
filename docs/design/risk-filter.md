# Risk filter and background risk scan — Design

Started Dec 2, 2026. This file is the design of record for filtering the Changes view by the AI's risk rating.

## Status

| Milestone | Status | Notes |
| --- | --- | --- |
| Design doc (this page) | Done | |
| Risk index (persistent, per model) | Released (1.0.0) | `src/risk/index.ts` |
| Background risk scan (newest or oldest n) | Released (1.0.0) | `src/risk/scan.ts`, on the existing `BackgroundQueue` |
| Risk filter in the filter picker | Released (1.0.0) | `minRisk` / `maxRisk` on `CommitFilter` |
| Changes view: risk icons, groups, progress, badge | Released (1.0.0) | |
| Cosmetic-only commits rated low without AI | Released (1.0.0) | `src/risk/cosmetic.ts`. Checked before the cost gate when no overview is cached; recorded with the `LogicDistillery` signature, which is never stale. |

Built and unit-tested (12 tests); not yet tried in a VS Code window. Ships with the next PR This release, which is on hold until the LogicDistillery design's items are done.

## Summary

Every overview already rates a change's risk as low, medium or high, with reasons. Today that rating is only visible
after opening a commit. This feature lets a reviewer filter the commit list by risk ("risk ≥ medium"), which means
PR This has to rate commits it hasn't been asked to explain. It does that with a background scan over the newest or
oldest n commits that match the rest of the filter, and the list updates as ratings arrive.

**Goals**

- Filter commits by risk at least / at most a level, combined with every existing filter.
- Control what gets scanned: how many commits, and whether the newest or the oldest.
- Show scan progress, and show commits joining or leaving the filtered list as they are rated, without the list
  jumping around.
- Never spend cloud API calls without the user agreeing to it.
- Show a commit's risk wherever PR This already rated it, with or without a filter.

**Non-goals**

- A cheaper risk-only prompt. Each scan produces the full overview, so opening a scanned commit is instant and the
  rating matches what the Lens shows.
- Rating uncommitted changes or branch comparisons in the list.

## How risk is produced today

- `Overview.risk` is `{ level: 'low' | 'medium' | 'high'; reasons: string[] }`, written by the overview prompt.
- Overviews are cached by a key that includes the provider, base URL, model, explanation language and diff budget.
  Changing any of them changes the key, so a commit's rating is tied to the model that produced it.
- Background work runs on `BackgroundQueue` (`src/ai/prewarm.ts`): one job at a time, and any interactive action
  aborts the running job and requeues it.
- `prThis.backgroundPrewarm` (`local`, `always`, `off`) decides whether background AI work may run; `local` allows it
  only for providers that keep code on this machine.
- Commit filters run inside git (`listCommits`), capped at `prThis.commitCount`.

## Design

### Risk index

`src/risk/index.ts` keeps one record per commit:

```ts
interface RiskRecord {
  level: 'low' | 'medium' | 'high';
  reasons: string[];
  model: string; // provider id + base URL + model that rated it
  at: number;    // when it was rated (ms)
}
```

- Keyed by repository root and full SHA; stored as one JSON file in `globalStorageUri/risk/index.json`, written at most
  once a second, capped at 5,000 records (least recently rated go first).
- Recorded whenever an overview for a commit is produced or read from the cache: by the scan, by opening a commit in
  the Lens, and by the existing HEAD pre-warm.
- A record from a different model than the current one is **stale**: it is still shown (with a "rated by …" note) and
  still used by the filter, because a rating from another model is better than none. The scan doesn't redo stale
  records unless asked to (**Rescan with current model**), since on a cloud provider that would cost a call per commit.
- **Clear Explanation Cache** also clears the index.

The index exists so that filtering and drawing the tree never read overview cache files, and so ratings survive the
overview cache's 30-day pruning.

### Which commits are candidates

- With a risk filter set, the list shows the **scan window**: the n newest (or oldest) commits that match the rest of
  the filter. `prThis.scan.count` (default 50, 1–500; `prThis.riskScan.count` before 1.2) is n; `prThis.scan.order` (`newest` or `oldest`) picks the
  end of history to start from.
- `listCommits` gains an `order` option. For `oldest` it counts the matches (`git rev-list --count` with the same
  filter arguments) and skips to the last n; for filters that need a file scan, it walks history oldest-first
  (`--reverse`) and stops at n.
- The list is always shown newest first, whatever the scan order.

### The scan

`src/risk/scan.ts` (`RiskScanner`) turns the window into background jobs on the shared `BackgroundQueue`:

- Each listing of the window calls `scanner.sync(root, commits)`. Commits with a current or stale record are done;
  the rest are queued, in scan order, behind any pre-warm work already queued.
- A job builds the commit's session, and if it has files, asks the analyzer for its overview (a cache hit costs
  nothing), then records the risk. A commit with nothing to explain (an empty or merge-only commit) is marked
  **not rateable** for this run.
- Interactive work preempts the scan exactly as it preempts pre-warming.
- A failure leaves the commit unrated with the error in its tooltip; it isn't retried until the window changes or the
  user resumes the scan.
- **Pause** cancels the queued jobs and keeps what was rated; **Resume** queues the rest again. Clearing the risk
  filter stops the scan.
- Changing provider or model restarts the scan for the new model; old ratings become stale.

### Cost

A scan that needs new overviews costs one AI request per commit.

- When `backgroundPrewarm` allows background work for the current provider (`local` with a local model, or `always`),
  the scan just runs.
- Otherwise (a cloud provider under `local`, or `off`), setting a risk filter asks first: *"Rate up to 50 commits with
  Claude Sonnet? Commits already explained are free; each other one is one request."* with **Scan** and **Use existing
  ratings only**. The answer holds for that provider and model until VS Code restarts.
- With **Use existing ratings only**, cached overviews are still read (free), and the rest stay in **Not scanned yet**
  with a **Scan…** action on the filter row.

### The filter

`CommitFilter` gains `minRisk` and `maxRisk` (`'low' | 'medium' | 'high'`), set from the filter picker as **Risk at
least…** and **Risk at most…**, matching the existing minimum/maximum file and line filters. Git ignores them; the
view applies them to the window after git has filtered it.

### Changes view

Tree views can't animate, so the list stays readable through stable order, grouping and counts:

```text
MATCHING COMMITS
⚲ risk ≥ medium · scanned 18/50 · 4 match        [⏸] [✕]
● Fix race in session cache          alice · 2 days ago · high risk
● Rework provider retries            bob · 5 days ago · medium risk
▸ Not scanned yet (32)
▸ Below the filter (14)
```

- **Matches** are listed in date order, so a commit that gets rated slots into place instead of reshuffling the list.
- **Not scanned yet** holds the window's unrated commits; they leave it as they are rated. Failed and not-rateable
  commits stay here with a warning icon and the reason in the tooltip.
- **Below the filter** (or **Above the filter** for "risk at most") holds rated commits that don't match, collapsed, so
  a reviewer can still find them.
- The filter row shows progress and has **Pause** / **Resume** and **Clear filter** buttons. While the scan runs, the
  view shows its progress bar.
- The view's badge shows the number of matches.

Risk shows on every rated commit, filtered or not: a filled circle in red (high), amber (medium) or green (low), the
level in the description, and the reasons in the tooltip. A stale rating uses a hollow circle and says which model
rated it. Unrated commits keep today's icons (sparkle when an explanation is cached, a commit icon otherwise).

### Settings

| Setting | Default | Scope | Description |
| --- | --- | --- | --- |
| `prThis.scan.count` | `50` | Window | How many commits a risk filter rates: the newest or oldest that match the rest of the filter (1–500). |
| `prThis.scan.order` | `newest` | Window | Rate the `newest` or the `oldest` matching commits. |

Whether the scan may spend cloud calls stays with `prThis.backgroundPrewarm` (machine scope) plus the prompt above, so
a repository's settings can't make it spend.

## Security and privacy

- The scan sends exactly what opening each commit would send, through the same redaction, exclusions and secret-file
  rules.
- The index holds risk levels, reasons and model names, which paraphrase the code like the explanation cache does. It
  is cleared with the cache.

## Testing

- Risk index: record, stale detection, cap and eviction, debounced persistence, reload.
- Filter: `minRisk`/`maxRisk` matching, grouping of matches, unscanned and filtered-out commits.
- Scanner against a fake analyzer: scan order, skipping rated commits, preemption, pause/resume, failure, cost gate.
- `listCommits` with `order: 'oldest'`, with and without the file-scan path, against a temporary repository.

## Later

- **Cosmetic-only commits** (built). Before asking the model, the scan distills the commit with LogicDistillery (local,
  free) when every file is in a language turned on. If every change is only layout or comments, the commit is rated low
  with that reason and no request, even with a cloud provider that hasn't been approved. A cached overview still wins,
  so the list agrees with the Change Lens. Any file LogicDistillery can't describe sends the commit to the model.
- **Rescan with current model** as a command on the filter row.
