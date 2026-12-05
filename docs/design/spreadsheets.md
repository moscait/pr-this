# Spreadsheet formulas (LogicDistillery `xlsx`) — Design

Started Dec 3, 2026. This is PR This's side of LogicDistillery's spreadsheet support (its `docs/SPREADSHEETS.md`;
coming in v0.1.6 with `rule_key` and field changes). It extends the [LogicDistillery integration](logic-distillery.md)
to Excel workbooks.

## Status

| Milestone | Side | Status | Notes |
| --- | --- | --- | --- |
| Design (this page) | PR This | Done | LogicDistillery answered every ask; see [Decisions](#decisions-dec-3-2026) |
| `xlsx` module, with all five asks | LogicDistillery | Released (v0.1.6) | LogicDistillery #26; released in v0.1.6 (distiller 1.7.0) |
| Workbooks in logic changes, the AI prompts and the suggestion banner | PR This | Released (1.2.0) | Step 1 below; see [As built](#as-built-dec-4-2026) |
| Calculations: each output formula read with everything it uses (v0.1.12) | Both | Released (1.5.0) | See [Calculations](#calculations-v0112) |
| Code that reads or writes a cell, linked to its formula | PR This | Done (unreleased) | Step 2 below; see [As built (step 2)](#as-built-step-2) |

## Calculations (v0.1.12)

LogicDistillery v0.1.12 adds a rule kind `calculation`: for each output (a formula no other formula uses) that uses at
least one other formula, one rule that reads the whole path to it, with the output's cells. It is modified when any
formula, validation or constant it folds in changes, so a changed rate shows the constant and the calculation, and no
formula. For example:

```text
CALCULATION Invoice.NetTotal_calculation  [B8]
  INPUTS: UnitPrice, Qty, Rates.VipDiscountRate = 0.05
  FOR EACH row IN Invoice rows 2-3
    SET LineTotal = UnitPrice * Qty
  SET Subtotal = SUM(LineTotal)
  SET Discount = Subtotal * Rates.VipDiscountRate
  RETURN ROUND(Subtotal - Discount, 2)
```

This is what made workbook logic meaningful to read: before, each formula was described alone
(`RETURN Subtotal - Discount`).

- **Kind:** the first word of `rule_key` (`calculation Invoice.NetTotal_calculation`), part of LogicDistillery's
  contract. PR This never reads it from the `_calculation` suffix, which only keeps names unique (`ruleKind`,
  `isCalculation` in `src/shared/logic.ts`).
- **Logic changes card:** calculations are listed after the formulas, with a *calculation* tag whose tooltip explains
  them.
- **File pill:** counted on their own, e.g. "1 constant changed · 1 calculation changed · data changed".
- **AI prompts:** each workbook rule is named `formula` or `calculation`, and the instructions say what a calculation
  is, so a model doesn't read a changed calculation as a changed formula.
- **Grounding:** a calculation's name in AI text is confirmed as "Calculation …".
- v0.1.12 also rewrites formula pseudocode (lookups, conditional sums, header-named ranges, `_xlfn.` functions), so a
  workbook reads differently once after the pin. Within a change both sides use the same version, so nothing shows as
  modified because of it.

## Summary

A workbook is a binary file to git, so PR This shows a change to one as "binary file" and the AI gets nothing to read.
Yet workbooks often hold real business logic: pricing, fees, thresholds, eligibility rules. LogicDistillery's `xlsx`
module reads a workbook's formulas and data validations and describes them as rules with pseudocode, like functions
in code. With it, PR This can show which formulas a workbook change touched, tell a change to the numbers from a
change to the calculation, and give the AI those facts.

**Goals**

- A changed workbook gets a *Logic changes* card listing the formulas that were added, removed or changed, with
  before/after pseudocode, as code does.
- A change that only edits data is recognised as such, both in the UI and by the risk scan.
- File explanations, Ask and the overview get the changed formulas as facts.

**Non-goals**

- Showing the workbook's data, or a cell-by-cell diff of values.
- Older `.xls`, `.ods` and other formats. LogicDistillery reads Office Open XML only.
- Evaluating formulas.

## What LogicDistillery provides

As built for v0.1.6 (LogicDistillery's `docs/SPREADSHEETS.md` is the reference):

- **Rules.** Formula cells and data validations become rules (`FORMULA`, `CHECK CONSTRAINT`). Formulas filled down a
  column collapse into one rule with its range (`[D2:D201]`).
- **Names.** Cell references are lifted to names, from defined names, table column headers, header rows and adjacent
  labels, so pseudocode reads `Subtotal - Discount` rather than `B6-B7`.
- **Data is ignored.** Rows of values aren't rules, so a data-only edit gives no changed rules.
- **Binary input.** `distill` accepts `source_base64` for a binary file. `changed_rules` with no hunks compares every
  rule, which is what a file with no text diff needs.
- **Its own module**, `logic-distillery-xlsx.wasm` (about 1.5 MB), like each programming language.
- **Cell locations.** Each rule has `cells: {sheet, range}`, and each changed rule `before_cells` and `after_cells`. For
  workbook rules, `line_span` is worksheet rows, covering the whole filled range.
- **Identity.** A formula's `rule_key` is its kind and name (`formula Invoice.NetTotal`), so moving it to other cells
  isn't a removal and an addition. Validations work the same way.
- **Data changes.** Each RuleIR has `data_sha256`, a hash over every cell that isn't a formula, and `changed_rules`
  reports `data_changed`. A changed constant (a single rate or threshold cell, see below) is reported in `fields`,
  for example `Rates.VipDiscountRate = 0.07`, so it counts as a logic change, not data only.
- **Limits.** The reader refuses a workbook with more than 10,000 parts, a part over 128 MiB uncompressed, or more than
  512 MiB uncompressed in all, counted as it reads rather than trusted from the zip headers. Worksheets are streamed. A
  formula over 4,096 tokens or nested deeper than 64 is kept as its raw text.
- **Links from code to cells:** Python (`openpyxl`, `xlwings`), Java (Apache POI), C# (ClosedXML, EPPlus) and
  TypeScript/JavaScript (`xlsx`, `exceljs`) calls that read or write a cell become `SheetRef` statements that resolve
  to the workbook's formulas.

## Design

### Step 1: workbooks as a logic language

**The language.** `xlsx`, labelled **Excel**, for `.xlsx` and `.xlsm` files. It is turned on in
`prThis.logicDistillery.languages` like the others, so the [suggestion banner](logic-suggest.md) offers it when a
change has workbooks. It is pinned and downloaded like the other modules, never bundled.

**Reading a workbook.**

- Workbooks are binary in git's diff, so they need an exception to today's rule that binary files are not distilled
  (`logicEligible`). Only `.xlsx` and `.xlsm` get it.
- Both sides are read from git as bytes, as they are now, and sent to the worker as base64 rather than decoded as text.
- The RuleIR cache works unchanged: it is keyed by distiller version, language and git blob.
- `changed_rules` is called with no hunks, so every rule is compared.
- **Size:** a workbook's size is mostly data, which the module skips but still has to unzip. The limit for workbooks is
  20 MB per side, against 1 MB for code. Larger workbooks show "too large to describe".

**The Change Lens.**

- **Files level:** the logic pill on the file card, such as `2 formulas changed` or `1 constant changed`. With no
  changed rules or fields:
  - `data_changed` true: a **Data only** pill. The formulas, validations and constants are the same; only data differs.
  - `data_changed` false: a **Formatting only** pill, for changes to styles, column widths and the like. This is the
    workbook's *Cosmetic*.
- **Lines level:** a binary file has no hunks to show, so the *Logic changes* card is the file's main content.
  - Each rule shows its sheet and cell range from `cells` (`Invoice!B8`, `Lines!D2:D201`) instead of line numbers,
    with before/after pseudocode. There is no link to a hunk.
  - Changed constants are listed with their old and new values, through the same `fields` support the Java and C#
    field changes need in v0.1.6.
- **Header mark and banner:** as for the other languages.

**AI prompts.**

- A workbook's diff can't go to the AI today, so the changed formulas become the file's whole content in the file and
  Ask prompts, inside the same untrusted, redacted block as other logic facts.
- In the overview, a workbook with formula changes is described by them, and a data-only workbook takes the smallest
  share of the prompt, as cosmetic files do.
- Excluded files (`prThis.excludeFromAI`) and possible secret files are never read, as for every language.

**Risk scan.** A commit whose only changes are workbooks with data or formatting changes only, plus any cosmetic code
changes, is rated low without an AI request, extending the cosmetic-only shortcut. This needs every workbook in the
commit to be described; one too large to describe means the commit is rated normally.

**Metrics.** Formula complexity (`max_nesting_depth` and the others the module reports) appears like code metrics if
the module's `file_metrics` provide it; otherwise metrics show nothing for workbooks.

### Step 2: code that reads or writes cells

Once step 1 is in use. A rule card for a formula lists the code that reads or writes its cells, and a code rule that
reads a cell shows the formula behind it, using LogicDistillery's `SheetRef` resolution. This reuses phase 4's
[callers](callers.md) machinery, with one change: the candidate files are code files that mention the workbook's file
name, searched with `git grep` in the languages whose spreadsheet libraries LogicDistillery recognises. Its own design
section will follow when step 1 ships.

## As built (Dec 4, 2026)

- The `xlsx` module is pinned (from v0.1.9, now v0.1.10) with the others (1.5 MB); `xlsx` and `xlsm` map to it.
- A workbook is still excluded from the diff the AI sees ("binary file"), but `logicEligible` makes an exception when
  that is the only reason, so files excluded by `prThis.excludeFromAI` or as possible secrets are never read.
- Both sides are read from git as bytes and sent as `source_base64`; the 20 MB limit per side is checked by `cat-file -s`
  before reading. `changed_rules` gets no hunks (a binary file has none), so every rule is compared.
- In commit summaries (phase 5), a workbook's entry has no `hunks`, as `commit_changes` asks.
- **Data only** is a workbook whose rules and constants are unchanged (or only reformatted) but whose data changed;
  **Formatting only** is one with neither. Changing a constant also changes the data hash, since a constant is a cell
  that isn't a formula, so its pill reads `1 constant changed · data changed`.
- The risk shortcut counts data-only workbooks as cosmetic; the commit filter's **Hide cosmetic-only** does not, since
  `commit-logic`'s `cosmetic` requires that no data changed.
- Prompts: a described workbook's facts replace its diff in the file and Ask prompts; the overview gets every described
  workbook's facts in one untrusted block, sharing a quarter of the budget.
- Metrics are not shown for workbooks yet.

## As built (step 2)

- **Worker & client (`src/logic/protocol.ts`, `worker.ts`, `client.ts`):** added the `calls` query op (with LogicDistillery v0.1.14's `file_path` scoping) alongside `callers`.
- **Bidirectional linker (`src/logic/sheetLinks.ts`, called from `findCallers`):**
  - **Workbook formula -> code:** for each changed non-reformatted workbook formula (excluding folded `calculation` summaries, which LogicDistillery does not target directly), searches enabled spreadsheet-capable code languages (`python`, `java`, `csharp`, `typescript`, `javascript`) with `git grep -F` for the workbook's basename, distills the workbook and candidate code files through `RuleIrSource`, resolves `SheetRef` edges with `callers`, and attaches `access` (`read` / `write`) and `target` (workbook filename) onto `rule.callers`.
  - **Code rule -> workbook formula:** for each changed code rule in those languages when `xlsx` is enabled, walks its already-cached RuleIR statements for `sheet_ref` nodes; when any are present, matches repository workbooks (respecting `prThis.excludeFromAI` and secret-path guards, 20 MB limit), resolves cell references via `calls`, and records `CellFormulaLink` entries (`workbook`, `formula`, `cell`, `access`, `line`, lifted `summary`) on `rule.sheetRefs`.
- **UI, prompts, grounding, and CI bundles:**
  - `Logic.tsx` labels workbook formula callers as *Cells read/written by* with `reads`/`writes` annotations, and renders a *Workbook cells* row on code rule cards linking each accessed cell to its formula, lifted expression, workbook, and clickable code line.
  - `prompts.ts` includes both directions in `logicFacts`, `grounding.ts` indexes linked formulas and cells so AI references to them are confirmed and counted as exact logic facts, and `src/ci/load.ts` validates the new fields inside signed CI bundles.

## Asks of LogicDistillery

All five were answered on Dec 3, 2026, and are built into v0.1.6 (not yet released):

1. **Limits on decompression.** Done; see [What LogicDistillery provides](#what-logicdistillery-provides). Tested with a
   128 MiB part packed into under 2 MB, which is refused.
2. **Which workbook values reach the RuleIR.** Formulas and validations as written; sheet, defined-name, table and
   column names; and cell values only as numbers, booleans or text of at most 64 characters, from:
   - constants: a single cell that a defined name or a single-cell formula refers to, or a fixed-row reference (`B$2`);
   - the label to the left of a constant or of a single-cell formula;
   - header rows (rows 1–5, or a table's header row).

   Ranges are never read. A filled column's row-relative references (`B2` in `D2=B2*C2`, filled down) are named after
   their column header, and their values aren't read. (Fixing this closed a leak where the first data row's label and
   value became a constant.)
3. **Cell locations.** Done: `cells`, `before_cells`, `after_cells`.
4. **Data-only changes.** Done: `data_sha256` and `data_changed`.
5. **One release.** v0.1.6 carries `rule_key`, `fields` and `xlsx` together.

## Security and privacy

- Everything runs locally. Workbooks are read from git and parsed in the existing worker; the only download is the
  `xlsx` module, pinned like the others.
- A hostile workbook can at worst exhaust the worker, which is killed after its timeout and restarted (Ask 1 keeps it
  from getting that far).
- Workbook data is never sent to the AI: only formulas, validations, names and the values Ask 2 defines (constants,
  their labels and headers, at most 64 characters each), redacted like the rest of the logic facts. The README and
  privacy notes will say so in those words. A workbook matching `prThis.excludeFromAI` is never read.
- The module refuses oversized or deeply nested workbooks itself, and PR This's 20 MB limit per side applies before
  anything is sent to the worker.

## Testing

- Workbooks built by the tests (a zip of XML parts, like LogicDistillery's fixtures): a changed formula, a formula
  filled down further, a data-only edit, a new validation, a renamed sheet, a workbook over the size limit.
- The real `xlsx` module on a temporary repository: both sides read from git as bytes, cached by blob, `changed_rules`
  with no hunks.
- The Data only pill, the rule cards with cell ranges, and the banner offering Excel.
- Prompts: formulas inside the untrusted block, no cell values beyond what Ask 2 allows.
- Risk scan: a data-only commit rated low without an AI request; one with a workbook too large to describe rated
  normally.

## Decisions (Dec 3, 2026)

1. **Step 1 ships on its own**, before step 2 (code linked to cells).
2. **20 MB per workbook side** is PR This's limit, checked before anything reaches the worker.
3. **The release after the v0.1.6 pin.** The pin (overload fix, field changes) ships first, likely as 1.1.0 with the
   suggestion banner; spreadsheets follow in the next release, so the largest piece doesn't hold up the rest.
