# Callers of changed rules (LogicDistillery phase 4) — Design

Started Dec 2, 2026. This file is the design of record for showing who calls the rules a change touches. It is phase 4
of the [LogicDistillery integration](logic-distillery.md#phased-plan).

## Status

| Milestone | Status | Notes |
| --- | --- | --- |
| Design doc (this page) | Done | Decisions: in 1.0.0, with T-SQL, in prompts as well as the UI |
| Candidate files by name (`git grep`) | Released (1.0.0) | `filesMentioning` in `src/logic/callers.ts` |
| Callers pass: distill candidates, `callers` per rule | Released (1.0.0) | `findCallers`, run by `SessionLogic.distill` when the Change Lens asks; a new worker op `callers` |
| Rule cards show callers (Lines) | Released (1.0.0) | `CallersRow` in `Logic.tsx`; links open the caller at that side of the change |
| File and Ask prompts include callers | Released (1.0.0) | In `logicFacts`, so the overview's stand-in rules carry them too |
| Supertypes followed, so inherited calls resolve | Released (1.1.0) | `filesDeclaring`, `typeNames` in `src/logic/callers.ts`; see [Supertypes](#supertypes) |
| TypeScript callers; each rule keeps only the calls resolved to its own file | Released (1.6.0) | LogicDistillery v0.1.13 resolves TypeScript calls through declared types; see [TypeScript, and rules sharing a name](#typescript-and-rules-sharing-a-name) |
| SQL run from application code (Java, Python, TypeScript) as callers of procedures and table triggers | Done (unreleased) | Added `java`, `python`, `typescript` to SQL families, case-insensitive SQL candidate grep, and trigger table-name matching; see [SQL from application code](#sql-from-application-code) |
| Python callers through type hints, constructors, inheritance, and imports | Done (unreleased) | Added `python` to `CALLER_LANGUAGES`, `FAMILY`, `DECLARES` (`class`), and `bindsByImport`; see [Python](#python) |
| JavaScript callers through ESM/CommonJS imports, constructors, and inheritance | Done (unreleased) | Added `javascript` to `CALLER_LANGUAGES`, `FAMILY`, `PATTERNS`, `DECLARES` (`class`), and `bindsByImport`; see [JavaScript](#javascript) |
| LogicDistillery: `callers` for several names at once, and unresolved calls | Released (1.2.0) | LogicDistillery v0.1.10; see [Asks of LogicDistillery](#asks-of-logicdistillery) |

## Summary

Phase 1 tells a reviewer which rules a change touched. The next question is usually "what else does this affect?"
This phase answers it deterministically: for each rule a change added, modified or removed, it shows the rules that
call it, found by LogicDistillery's call resolution, with links to each call. The callers also go to the AI as facts, so
explanations can talk about impact without guessing.

**Goals**

- Callers of each changed rule, in the Lines level rule cards, with file and line and a link to each call.
- The same callers, as facts, in the file and Ask prompts.
- Never claim "no callers" when the real answer is "none found".
- Bounded cost: no repository-wide distill, nothing that slows opening a change.

**Non-goals**

- Callers of callers (a call tree). One level only.
- Callers in other repositories or services.
- Languages whose calls LogicDistillery can't resolve yet (Python, TypeScript, JavaScript).

## What LogicDistillery gives us

The WASM `query` op `callers` (LogicDistillery #13) takes a list of RuleIR documents and a rule name, builds a call graph
over those documents, and returns every call that resolves to that rule:

```json
{ "op": "callers", "documents": [ /* RuleIR */ ], "name": "Billing.lateFee" }
```

Each result is a `CallEdge`: the calling rule (`qualified_name`, `file_path`, `start_line`), the call's line when it is
a statement, the call as written (`this.fees.lateFee`), and its resolution. A caller counts when its call is
`resolved` to the rule, or lists it among `candidates` (a call through an interface or base class).

Two properties drive this design:

- **It only sees the documents it is given.** A caller in a file we didn't distill is invisible. Choosing those files is
  most of the work.
- **Unresolved calls are not reported as callers.** For a language whose receiver types LogicDistillery can't determine,
  callers are missing from the resolved list. So an empty answer means "none found", never "none". Since v0.1.10, calls
  with the rule's name whose target is still open are listed separately as possible callers.

Call resolution across files works for **Java** and **C#** (LogicDistillery #5), and for **T-SQL**: procedures,
functions and triggers, including SQL that C# sends through ADO.NET, Dapper or EF Core. Python waits on LogicDistillery
P5 (type hints) and TypeScript and JavaScript on its TypeScript type-information item.

## Design

### Which rules

For each file whose logic facts are ready, the rules with `change` of:

- `modified` and `added`: callers in the code **after** the change.
- `removed`: callers in the code **before** the change ("what used to call this"). A caller that still exists after the
  change would usually be a compile error, which is worth seeing.
- `reformatted`: none. Nothing about the rule changed.

### Which files: candidates by name

A call to `lateFee` must contain the text `lateFee`. So the candidate files for a rule are the files in the same
language family that contain its simple name as a whole word, found with `git grep`:

```sh
git grep -l -w -F -e lateFee -e waive <rev> -- '*.java'          # a commit or branch side
git grep -l -w -F -e lateFee -e waive -- '*.java'                # uncommitted changes (working tree)
```

- `git grep` reads the commit's own tree, so a commit is searched exactly as it was, with no checkout, like metrics.
- It finds the call sites and the declarations the resolver needs (the interface that declares the method and the
  classes that implement it), since those contain the name too.
- Families: Java with Java; C# with C# and T-SQL; T-SQL with T-SQL and C#.
- The changed files themselves are always included.
- Excluded and secret files are left out, as everywhere else.

What this misses: a call through a subtype whose file doesn't mention the name (`class Late extends Fees {}` and a call
`late.lateFee()`), where the resolver needs `Late`'s supertypes. That call comes back `external`, so the caller is
missed. LogicDistillery measured this against a full scan, and it isn't rare: on ion-java the name search found 75.7%
of the callers (97.4% on schemaspy, 94.5% on restate-sdk-dotnet). So the search also follows supertypes; see
[Supertypes](#supertypes).

### Supertypes

Added in 1.1, following LogicDistillery's measurement (its ROADMAP, "Callers of changed rules in pr-this"):

- From the RuleIR of the files found by name, collect the supertypes their types extend or implement
  (`types.types[].supertypes`) that no file in the set declares.
- Find the files that declare them with `git grep -E` for `class|interface|enum|record` (Java) or
  `class|interface|struct|record` (C#) followed by the name, in the same tree. Names must be plain identifiers.
- Distill those files through the same cache and repeat, up to four levels, so `Foo extends Mid extends Base` is
  followed.
- At most 100 extra files per side of a change. Excluded and secret files are skipped as before.
- The card and the prompt say how many files were searched this way ("in 2 files that mention `fee` and 1 that
  declares a supertype").

LogicDistillery's measurement for this step: 97.6% (schemaspy), 99.6% (ion-java), 97.0% (restate), at a median of 4, 11
and 5 files.

### Cost limits

- At most **200 candidate files** per change, and 1 MB per file, like logic facts. Past the limit, the files that mention
  the most changed rules are kept and the card says "searched 200 of 640 files that mention these names".
- Candidates are distilled through `RuleIrSource`, so each version of a file is distilled once per distiller version and
  shared with logic facts and metrics. A second change in the same repository mostly hits the cache.
- One `callers` query per changed rule, with only that rule's candidates as documents, so each graph stays small.
- The pass runs after logic facts, in the background, and is cancelled when the panel closes or the change is reloaded.
  It never runs for the risk scan or background pre-warming.

### Changes view and Change Lens

At the Lines level, each rule card gets a **Called by** row:

```text
modified  Billing.lateFee  (L42-L58)
  Called by 3:  Invoice.close (Invoice.java:88) · Reminders.send (Reminders.java:31) · Fees.apply (via IFees, 2 of 2)
```

- Each caller links to its call line (or the caller's first line when the call has no line).
- A call through an interface or base class says so ("via IFees"), with the number of candidates.
- **"No callers found in 37 files that mention `lateFee`"**: always with the scope, never a bare "no callers".
- Python, TypeScript and JavaScript rule cards show nothing about callers until LogicDistillery resolves their calls.

The Files level gets nothing new. A count pill on file cards would be easy to add later if it proves useful.

### Prompts

The file and Ask prompts already include a file's logic facts. Each changed rule gains its callers, inside the same
untrusted, redacted block and within the same quarter of the budget:

```text
- modified  Billing.lateFee  (L42-L58)
  called by: Invoice.close (src/Invoice.java:88), Reminders.send (src/Reminders.java:31)
```

Past the budget, the list is cut to a count ("and 12 more callers"). The instruction tells the model the list is what
LogicDistillery found in files that mention the name, not necessarily every caller. The overview prompt is unchanged in
this phase.

### Settings

None new. Callers follow `prThis.logicDistillery.languages`: a language turned on gets callers where LogicDistillery
can resolve them.

## Security and privacy

- Everything runs locally. Candidate files are read from git and distilled in the existing worker; nothing new is
  downloaded and no new network request is made.
- Caller names and paths go to the AI only inside explanations the user asks for, redacted like the rest of the logic
  facts. They are names and locations, not code.
- `git grep` gets the rule names as fixed strings (`-F`, after `--` separation for paths), so a rule name can't inject
  options or patterns.
- Excluded and secret files are never searched, distilled or listed.

## Testing

- Candidate search on a temporary repository: a commit side and the working tree, whole-word matching, the language
  families, exclusions, and the 200-file cap.
- The real Java module: a caller in another file, a call through an interface (candidates), a removed rule's callers on
  the before side, and a subtype call that is missed (documented, not "fixed").
- The real C# and T-SQL modules: a C# method that runs a procedure is a caller of that procedure.
- Prompts: callers inside the untrusted block, redacted, cut to a count past the budget.
- Webview: the Called by row, the "none found in N files" wording, and no row for Python or TypeScript.

## Asks of LogicDistillery

Both shipped in LogicDistillery v0.1.10 and are used from PR This's v0.1.10 pin:

- **`callers` for several names at once** (`names: [...]`, answering `[{ name, callers, unresolved }]` in request order).
  `findCallers` sends one query per side and language family, over the union of the files each rule's search found, so
  the call graph is built once. Each rule then keeps only the calls in its own files, so its "searched N files" stays true.
- **Unresolved calls whose name matches** (`unresolved`): calls whose receiver type is unknown or ambiguous, or a bare call
  to no function found. `external` calls and calls on a scanned type without that method are left out by LogicDistillery,
  since they can't reach the rule. The card shows them dimmed as **May also be called by**, with the reason on hover, and
  the prompts as "may also be called by (receiver type unknown)". Such an entry has no line of its own, so it points at
  the calling rule's first line.
- Not done yet: turning callers on for Python and JavaScript, where most calls are unresolved today. That would show
  possible callers only, and needs its own wording.

## TypeScript, and rules sharing a name

- **Rules sharing a name.** `callers` matches a name by its last segment, in every file. So two modules that each have
  their own `run` function shared each other's callers. Java and C# methods are named with their class, so this mostly
  affected unqualified names. Each call's resolved target names its file (`resolution.target.file_path`, or any of
  `resolution.targets` for candidates), and a rule now keeps only the calls that reach its own file (`reaches`). A call
  with no target file is kept. LogicDistillery v0.1.14 adds a `file_path` to the query (LD PR #50), which would do the
  same filtering on its side.
- **TypeScript** (LogicDistillery v0.1.13): method calls resolve through declared types (fields, parameters), and
  function calls through the module and its imports. A structural type such as `x: { lateFee(n: number): number }` is
  correctly not a caller of `Fees.lateFee`. Files searched: `*.ts`, `*.tsx`, `*.mts`, `*.cts`; declaration files hold no
  code and are skipped.
- **Possible callers of a TypeScript function outside a class: only through path aliases.** Its calls bind through
  imports, which LogicDistillery resolves, namespace imports and re-exports included. A call it can't resolve is to a
  local function or parameter of the same name, or a method on an object, so it can't reach the rule; on this repository
  such lists were all noise (`git(...)` closures in tests, `p.resolve()` on promises). The exception is an import through
  a path alias (`@/util/helper`): LogicDistillery doesn't read tsconfig `paths`, so the call is unresolved with a reason
  saying "is a path alias", and it is kept under **May also be called by**. Methods keep the whole list, since a
  receiver of unknown type may be the class.
- **Shadowing** (fixed in LogicDistillery v0.1.14): a local function or parameter named like an imported one
  (`const run = () => 3; return run();`) used to be resolved to the import. v0.1.14 leaves it unresolved, with a reason
  that isn't an open one, so it is neither a caller nor a possible caller. The TypeScript callers test covers both.
- **`file_path` on the query** (v0.1.14): `callers` can now be limited to one file's rules. PR This still asks once per
  language family for all of a change's rules and filters by each call's target file (`reaches`), which gives the same
  answer without a query per file.
- **Checked** on this repository's own commits (for example 524deff, 20+ new functions across `src/ci` and `src/cli`):
  every listed caller was right.

## SQL from application code

- **Procedures and functions:** `FAMILY` for `tsql`, `postgresql` and `mysql` includes `java`, `python`, `typescript`
  and `csharp` (filtered to enabled languages), so JDBC (`prepareCall`), DB-API (`callproc`), TypeScript (`EXEC` /
  `CALL` queries) and ADO.NET (`SqlCommand`) calls resolve as callers of SQL procedures and functions.
- **Table triggers and ORM writes:** for SQL trigger rules (`trigger name(row of schema.table)`), `triggerTableName`
  extracts the target table name so candidate search greps for files mentioning the table (case-insensitively, matching
  SQL's case-insensitive identifiers and `@Table(name = "orders")` / `INSERT INTO orders` / `UPDATE orders`). Table
  write edges (`resolution.status === 'table'`) record `via` (e.g. `INSERT orders`, `UPDATE dbo.Orders`) and filter by
  `resolution.file_path` / `resolution.triggers` in `reaches`.

## Python

- **Methods:** resolved through parameter type hints (`p: BasePricer`), constructor calls (`BasePricer()`), and
  inheritance (`DECLARES.python = 'class'` brings in subclass files that don't mention the method name). Calls on
  untyped receivers (`def f(p): p.compute(x)`) are listed under **May also be called by**.
- **Top-level functions:** resolved through `from ... import ...` and aliased module imports (`import pkg.pricing as pr; pr.helper(...)`), filtered to the rule's own file by `reaches`. Like TypeScript, top-level Python functions bind through imports (`bindsByImport`), so an untyped object method call (`obj.helper()`) is not listed as a possible caller.

## JavaScript

- **Functions:** resolved through ESM named imports, namespace imports (`import * as calc`), and CommonJS
  `require(...)`, scoped to the rule's own file by `reaches`. Like TypeScript and Python, top-level functions bind
  through imports (`bindsByImport`), keeping out shadowed parameters and unrelated method calls.
- **Methods:** resolved through constructor calls (`new Calc()`) and class inheritance (`DECLARES.javascript = 'class'`
  pulls in intermediate base classes that don't mention the method name). Calls on untyped parameters (`function f(c) { c.add(); }`) are listed under **May also be called by**.

## Decisions (Dec 2, 2026)

1. Phase 4 is in 1.0.0, for Java, C# and T-SQL.
2. T-SQL is in the first cut, including C# that runs a procedure.
3. Callers go to the prompts as well as the UI.

## As built

- A cached RuleIR document keeps the path its content was first distilled at, so the worker rewrites every path in it
  to the file's current path before the `callers` query (`relocate`); otherwise links could point at a renamed file.
- Explanations already wait for a file's logic facts (up to 15 s). For Java, C# and T-SQL files they now wait for the
  callers too, under the same limit, so a file's explanation and its cache key don't depend on timing.
- The Change Lens may open a file outside the change only when it holds a caller found for this session, on that side.
- A rule whose call name is shorter than three characters, or a C# accessor of such a property, gets no callers
  (`callName`): searching for it would match too much.
- Tested against the real Java, C# and T-SQL modules on temporary repositories (`src/test/callers.test.ts`).
