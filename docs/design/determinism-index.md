# Determinism index — Design (proposal)

Started Dec 5, 2026. The [decisions](#decisions-dec-5-2026) are made.

## Status

| Step | Status | Notes |
| --- | --- | --- |
| Design (this page) | Done | |
| 1. References in AI text marked confirmed or contradicted | Released (1.4.0) | `src/shared/grounding.ts`, `Ref` in `webview-ui/src/grounding.tsx`; see [As built](#as-built-step-1) |
| 2. "x% exact" meter per view and per Ask answer | Released (1.4.0) | `measure` and `ExactMeter` in `webview-ui/src/grounding.tsx`; see [As built](#as-built-step-2) |
| 3. One number for the whole change | Done (unreleased) | `measureChange` in `src/shared/grounding.ts`, scope switcher in `ExactPanel`; see [As built (step 3)](#as-built-step-3) |

PR This shows two kinds of content side by side:

- **Exact content:** computed by code, so the same input always gives the same result. This is the diff, static
  analysis, code metrics, and LogicDistillery's rules, pseudocode, fields, cells and callers. It also includes the
  logic filters and the risk scan's no-model shortcut.
- **AI content:** written by a model, so it can differ from run to run and can be wrong. This is the overview, the
  architecture view, file and hunk explanations, Ask answers, commit messages, and AI risk ratings.

A reviewer should be able to see, at a glance, how much of what they're reading falls into each kind, and which AI
statements are backed by exact facts.

## Starting point: the Agent Nondeterministic Index

The proposal that prompted this scores an agent pipeline from 0 (deterministic) to 1 (chaotic):

```text
ANI = Σ(S_nd · C_nd) / ((S_total + G_human) · (1 + R_guard))
```

Here `S_nd` counts nondeterministic steps, `C_nd` weights them by complexity, `G_human` counts human gates, and
`R_guard` is guardrails per step. It doesn't fit PR This as it stands:

1. **It counts steps, but a reviewer reads content.** PR This runs a handful of fixed steps per change. What varies is
   how much of the screen each kind of step fills. A view that is 95% diff and one AI sentence is not "half AI"
   because two steps ran.
2. **`C_nd` is subjective.** Nobody can agree on a complexity weight for "explain this hunk". The amount shown is
   measurable.
3. **`G_human` doesn't apply.** The reviewer reads everything and acts on it. PR This has no gate that checks AI
   output before it's shown, so the term would always be zero, or would give the reviewer's own reading credit for
   the AI's reliability.
4. **Guardrails constrain form, not truth.** PR This's guardrails (a JSON schema, redaction, an untrusted-input frame)
   make output well-formed and safe. They don't make a sentence correct. What does lower the risk is **grounding**:
   an AI statement that names a rule, a file, a line or a cell that the exact facts confirm.
5. **The scale is hard to read.** Adding gates to the step count and multiplying by `1 + R_guard` don't give a
   share. A reviewer understands "70% exact" at once; 0.31 on an invented scale needs a legend.

## Proposed index

One number per view, and one for the whole change, read as **how much of what you see is AI-written**:

```text
        Σ  w_i · (1 − ½ · g_i)        over AI blocks
AI  =  ───────────────────────────
        Σ  w_i                         over all blocks shown
```

Shown as its complement, e.g. **"72% exact · 28% AI"**.

- **Blocks** (`i`) are the units already on screen: a panel, a card, a hunk note, an Ask answer, a diff hunk.
- **Weight** (`w_i`) is the amount the block shows, as visible characters of text. For a diff hunk it counts changed
  lines only, so context lines don't inflate the exact side. Characters are measurable and neutral, and roughly track
  reading effort.
- **Grounding** (`g_i`, 0 to 1, AI blocks only) is the share of the block's checkable references that the exact facts
  confirm. References are names and locations the facts can confirm: file paths, rule names, field and constant
  names, line numbers, sheet names and cell ranges.
  - A reference the facts confirm counts as grounded.
  - A reference that could be checked but matches nothing counts as ungrounded.
  - A reference that contradicts the facts (a rule that doesn't exist, the wrong cell) counts as ungrounded and is
    flagged. See [Showing it](#showing-it).
  - A block with no checkable references has `g = 0`.
- **The ½** caps what grounding can earn. Even when every name in an answer is right, its wording, its emphasis and
  its conclusions are still generated. So a fully grounded AI block still counts as half AI. This replaces
  `R_guard` with something PR This can measure per block.
- **Not counted:**
  - *Human gates* (point 3 above).
  - *Model temperature.* Explanations already use the lowest temperature a model accepts.
  - *Caching.* A cached answer shows the same text again, but it is no more correct than when it was first written,
    so it still counts as AI.

Worked example, from the Ask answer about `pricing.xlsx`:

- About 700 characters, with 14 checkable references: the file, the three sheets, the cells and ranges, the three
  totals and `VipDiscountRate = 0.05`.
- All 14 match the workbook's facts, so `g = 1` and the answer counts as 350 AI characters out of 700.
- If it had named a fourth sheet or the wrong cell for `NetTotal`, `g` would drop to 13/14 and that reference would be
  flagged.

## Showing it

- **Header meter:** a thin two-tone bar next to the provider badge, labelled "72% exact". Its tooltip breaks the
  number down by source, for example: diff 41%, metrics 12%, LogicDistillery 19%, AI explanations 22% (grounded
  14%), Ask 6%.
- **Block marks:** each AI block carries a small **AI** mark, and exact panels carry none (the default). LogicDistillery
  cards keep their still mark. This marks provenance the way the cloud and local badges already do.
- **References in AI text:** a confirmed reference gets a dotted underline. Hovering it shows the fact: "Rule
  `Invoice.NetTotal`, Invoice!B8, from LogicDistillery". A contradicted reference gets a warning underline that says
  what the facts show instead. This is the part most likely to change how people read AI output, and it is useful
  even without the number.
- **Per view:** the meter follows the zoom level (Intent, Architecture, Files, Lines). The Ask panel shows its own
  number for the current answer.

## How it is computed

- Entirely in the webview, from what it already has: the session (files, hunks, logic facts, metrics, diagnostics)
  and the AI results. No extra model call, no network, and no effect on prompts or caches.
- References are found in the rendered markdown: code spans, file-path patterns, `L12`/`line 12`, sheet-qualified
  ranges (`Invoice!B8`), bare ranges next to a sheet name, and qualified names. Each is matched against an index of
  the facts:
  - paths in the change;
  - rule, field and constant names from LogicDistillery;
  - line ranges of hunks and rules;
  - sheets and cells from workbook rules.
- Matching is exact (case-sensitive for code names), so the index never claims grounding it can't show. Text that
  looks like a reference but matches nothing in the index, with no near miss, counts as unchecked rather than
  contradicted. Only a near miss is flagged: the right rule name with the wrong file or cell, or a rule name one edit
  away from a real one.

## Limits

- Characters measure volume, not importance. One wrong sentence in the risk summary matters more than a long correct
  file narrative. The index says how much is AI-written, not how trustworthy each sentence is. Reference checking is
  what speaks to that, sentence by sentence.
- Grounding checks names and places, not claims. "`Invoice.NetTotal` now rounds to two places" is grounded by the
  name even if the rounding claim were wrong. The pseudocode next to it is what lets a reviewer check the claim.
- Without LogicDistillery, AI blocks have little to be checked against: paths and line numbers only. The index then
  leans on the AI side, which is accurate.

## Decisions (Dec 5, 2026)

The user agreed to each recommendation:

1. **Name:** the UI shows **"x% exact"**, and the docs call the measure the *determinism index*. Changed after 1.5.0:
   the UI shows **"x% deterministic"**, matching the measure's name; "verified" was considered and left out, since the
   number includes half of AI text whose names the facts confirm, which isn't verified content.
2. **Weight:** characters.
3. **Grounding cap:** ½.
4. **Order:** reference marks in AI text first, then the meter.

## As built (step 1)

- **What counts as a reference:** a code span in AI text. Every AI text PR This shows goes through the webview's
  `inline`/`Markdown` renderer: the overview, architecture descriptions, file and hunk explanations, and Ask answers.
  Models write file, rule and cell names in backticks. Plain-text paths and `L12`-style lines aren't checked yet.
- **Confirmed** when it names any of these:
  - a file of the change, by path, by its old path, or by a file name only one changed file has;
  - a rule, field, constant or caller name from LogicDistillery, qualified or by its last part;
  - a sheet;
  - a cell or range inside a workbook rule's cells, with or without the sheet.
  A dotted underline marks it, and the tooltip names the fact and its source.
- **Contradicted** only on two near misses, each marked with a wavy warning underline:
  - a path whose file name the change has in another folder;
  - a qualified name whose qualifier the facts know (`Rates`) but whose last part the change has only under another
    one (`Invoice.NetTotal`).
  The tooltip says what the change has instead. `this.lateFee`, unknown types, values and cells that no formula
  covers stay unmarked. Edit-distance near misses were left out: a name one letter from a changed rule is often a real,
  unchanged method.
- The index is built in the webview from the session it already has, and rebuilt when files' logic arrives. Nothing
  is sent anywhere, and prompts and caches are unchanged.

## As built (step 2)

- **Blocks** carry `data-src`, which is `ai`, `diff`, `analysis`, `metrics` or `logic`:
  - Every `inline`/`Markdown` render is `ai`, and so are the overview headline and hunk-note titles.
  - The change stats and the added and removed line text are `diff`. Line numbers and context lines don't count.
  - The static analysis card and per-line problems are `analysis`.
  - Both metrics cards are `metrics`.
  - The Logic changes card is `logic`.
  - Headers, buttons and labels carry no tag and don't count.
- **`measure`** walks the outermost tagged blocks of the view on screen (`main.stage`) and weighs each by its visible
  characters, whitespace collapsed. An AI block's `g` is its confirmed code spans divided by all its code spans. The
  header meter recomputes 250 ms after the view changes (MutationObserver).
- **The breakdown:** clicking the meter opens a panel with each source's share of the view, each with a bar, and how
  many of the AI text's code references the facts confirm. Contradicted references are listed with what the change has
  instead; clicking one scrolls to it. Escape or a click outside closes the panel.
- **While content is loading** the meter shows no number. Before the AI answers, a view holds only exact content, so
  a number would read "100% exact" and then drop. Loading placeholders carry `data-pending`: the AI shimmer and
  "thinking" placeholders are `ai`, and the pending metrics, analysis and Logic notes are `exact`. While any is on
  screen, the meter shows a faint, pulsing bar labelled "waiting for AI" (or "measuring…" when only exact content is
  pending). Its tooltip says why. The pulse stops when the system asks for reduced motion.
- **Ask answers** show `AI · x% exact · n of m references confirmed by the change's facts` under each finished
  answer, with any contradicted references counted in the warning colour. For a single AI block, "x% exact" is
  `½·g`.
- **The whole-change number** is left for later: it would need every view rendered or a second, data-based count. The
  per-view meter answers "how much of what I'm reading is AI" without it.

## As built (step 3)

- **Data-based whole-change count** (`measureChange` in `src/shared/grounding.ts`): computes one determinism index across
  the whole change without rendering every view:
  - **Exact:** added and removed diff lines across every file (context lines excluded), static analysis diagnostics on
    modified lines, code metrics, and LogicDistillery rules, pseudocode, fields, cells and callers.
  - **AI:** the overview (headline, intent, summary, risk reasons, key changes, review focus, components, flows and file
    summaries), every ready file explanation (narrative and hunk notes), and every finished Ask answer — each weighed by
    collapsed characters and grounded with the same `½ · g` cap against the change's `FactIndex`.
- **In the UI** (`ExactMeter` and `ExactPanel` in `webview-ui/src/grounding.tsx`): the header meter tooltip shows both
  numbers ("This view: x% deterministic · Whole change: y% deterministic"), and clicking the meter opens a breakdown
  popover with a **This view · x%** / **Whole change · y%** switcher, source bars, confirmed and contradicted reference
  counts across the whole change, and a coverage line noting which generated AI pieces (overview, file explanations, Ask
  answers) are included so far.
