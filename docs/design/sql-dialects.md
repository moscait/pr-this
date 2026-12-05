# SQL dialects (LogicDistillery v0.1.11) — Design

Started Dec 4, 2026. LogicDistillery v0.1.11 reads PostgreSQL and MySQL as SQL languages of their own, next to SQL Server
(T-SQL), with one WebAssembly module each. Until now PR This sent every `.sql` file to the T-SQL module. This page says
how PR This picks a file's dialect and what changes for the user.

## Status

| Milestone | Status | Notes |
| --- | --- | --- |
| Design (this page) | Done | |
| Pin v0.1.11 (distiller 1.8.0) | Released (1.3.0) | Every file's hash checked against my own download |
| `.sql` files routed by dialect | Released (1.3.0) | `sqlDialect()` from the pinned `distiller.mjs` |
| PostgreSQL and MySQL callers | Released (1.3.0) | Same as T-SQL: SQL calls SQL, and C# that runs it |
| Commit summaries agree with LogicDistillery's CLI for `.sql` files | Done (unreleased) | The CLI fix is in v0.1.12 (LogicDistillery #43); the shared fixture has three SQL commits; see [Commit history](#commit-history) |
| PostgreSQL and MySQL pseudocode: data statements | Done (unreleased) | v0.1.12 (LogicDistillery #45); see [Pseudocode quality](#pseudocode-quality) |
| Python callers (type hints, v0.1.11) | Not started | Judged on real output first; see [Later](#later) |

Released in 1.3.0 on v0.1.11. v0.1.12 (distiller 1.9.0) is pinned for the next release.

## Settings

`prThis.logicDistillery.languages` gains `postgresql` and `mysql`, next to `tsql`.
Each is its own module and download (PostgreSQL about 17 MB, MySQL about 1.5 MB, T-SQL about 12 MB), so each stays
opt-in, as every language is today. `.pgsql` and `.psql` files are always PostgreSQL.

## Picking a file's dialect

- A `.sql` file's dialect comes from `sqlDialect(text)` in the pinned, verified `distiller.mjs`, run in the worker, so
  PR This decides exactly as LogicDistillery does. It is decided per blob and remembered by blob SHA.
- Both sides of a file use one dialect, so `changed_rules` compares like with like: the after side's, or the before
  side's for a removed file. If the after side is undecided and the before side isn't, the before side's.
- A file undecided on both sides (portable SQL, such as a migration of `ALTER TABLE`s) takes the dialect most of the
  change's other `.sql` files show; on a tie, or with none decided, T-SQL. This is LogicDistillery's project-majority
  rule, applied to the change: reading every `.sql` file in the repository for each change would cost too much.
- `DiffFile.logicLanguage` holds the language used. Everything that showed a language from the file's extension (the
  file pill's title, the Logic changes card, the prompts) uses it.

## Turned off, and the suggestion banner

- A `.sql` file applies when its dialect is turned on. One whose dialect is off is marked `off` like any other file.
- Telling which dialect needs the 10 KB `distiller.mjs`, so dialects are decided whenever some language is turned on.
  The banner then names the dialect it found ("PostgreSQL").
- With every language off nothing is downloaded, so a `.sql` file is offered as T-SQL, as before. Once T-SQL is on, a
  PostgreSQL or MySQL script is recognized and its own dialect is offered.

## Callers

- PostgreSQL and MySQL join T-SQL in `CALLER_LANGUAGES`. SQL is searched in `*.sql` files whose dialect matches, and
  C# that runs SQL counts as a caller, as for T-SQL today.
- The `callers` query reads RuleIR only, so any module answers it. One query per side and language family stays as in
  1.2.0.

## Commit history

LogicDistillery's commit summaries must stay byte-identical to PR This's. LogicDistillery confirmed the rule above on
Dec 4 (one dialect per file, from the commit's blobs; an undecided file takes the majority of the commit's decided
`.sql` files, each counted once; T-SQL on a tie or with none decided; the summary's `language` is the dialect used).
v0.1.11's CLI read the working-tree file instead; v0.1.12 fixes it. The shared fixture
(`scripts/commit-logic-fixture.sh`) ends with three SQL commits, dated after the merge so the earlier commits keep
their ids:

- two PostgreSQL scripts, a MySQL script and an undecided `create table`, read as PostgreSQL by majority;
- a script changed from PostgreSQL to MySQL, read as MySQL (its after side);
- a commit with only an undecided script, read as T-SQL.

## As built

- `sqlDialect` runs in the worker from the verified loader (`op: 'sqlDialect'`), and each blob's answer is remembered
  by SHA (`src/logic/dialect.ts`). `settleSqlDialects` applies the rule; the Change Lens, metrics, commit summaries
  and rule history all call it, so a file reads in the same dialect everywhere.
- A searched file in the callers pass is decided from its own text; one that shows no dialect takes the change's.
- **History at the cursor** decides the open file's dialect from the editor text.

## Pseudocode quality

Checked on Dec 4 against the user's bar that every language gives meaningful pseudocode:

- **MySQL** reads well: `IF qty < 2 THEN / THROW 'too few'`.
- **PostgreSQL** reads well for `IF`, `RAISE EXCEPTION`, `PERFORM` and `RETURN`, but `SELECT … INTO v` and `INSERT`
  come out as raw statement text (`CALL INSERT INTO t(INSERT INTO t(...) VALUES (...))`), with a spurious call for an
  `INSERT`'s column list. T-SQL gives `SET @x = col (from t WHERE …)` and `CALL INSERT INTO t(col = value)`. LogicDistillery
  fixes all three in v0.1.12, with fixture tests pinning the output, and checks `RETURNING`, `ON CONFLICT`,
  `INSERT … SELECT` and MySQL's `REPLACE`/`ON DUPLICATE KEY UPDATE` for the same pattern.

**Rechecked on v0.1.12 (Dec 5):** PostgreSQL's `SELECT … INTO` now reads
`SET v_limit = credit_limit  (from billing.customers WHERE id = p_customer)`, like T-SQL. `INSERT` lists
`col = value`, `UPDATE` its assignments and `WHERE`, and `RETURNING … INTO v` reads `SET v = id (from the inserted
row)`. A table read only inside a write or a `SELECT … INTO` no longer gets a call of its own, so it no longer lists
that routine as a caller.

## Later

- **Python callers.** v0.1.11 resolves Python calls through type hints. They are turned on only once real output from a
  typed project shows callers worth listing; untyped code mostly comes back unresolved.
- **SQL inside application code** (Java, Python, TypeScript) and **ORM writes** reaching their tables: LogicDistillery
  resolves them, so a procedure's or table's callers could include application code. Not in this step.
