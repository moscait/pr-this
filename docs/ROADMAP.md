# Roadmap

What's done and what's left, at a glance. Each item links to the design doc that has the details and is the record;
this page only collects their status. Update it in the same PR as the design doc.

Last updated: 2026-12-22, releasing dependency changes and the vulnerability check (1.11.0).

## Logic changes (LogicDistillery)

See [logic-distillery.md](design/logic-distillery.md).

- [x] Rule cards with before/after pseudocode, logic pills, cosmetic-only files (0.8.0)
- [x] File and Ask prompts use the changed rules as facts (0.8.0)
- [x] Overview grounding and cosmetic-only weighting (1.0.0)
- [x] Code metrics from LogicDistillery, including Python and T-SQL (1.0.0)
- [x] Field changes and stable rule keys (1.1.0)
- [x] Suggest turning on languages a change uses ([logic-suggest.md](design/logic-suggest.md), 1.1.0)
- [x] Logic across history: logic index, **Rule changed…** filter, rule history ([logic-history.md](design/logic-history.md), 1.2.0)
- [x] Excel workbooks ([spreadsheets.md](design/spreadsheets.md), 1.2.0)
- [x] PostgreSQL and MySQL ([sql-dialects.md](design/sql-dialects.md), 1.3.0)
- [x] Workbook calculations; PostgreSQL and MySQL data statements (LogicDistillery v0.1.12, 1.5.0)
- [x] LogicDistillery v0.1.13: TypeScript calls resolved through types (1.6.0)
- [x] LogicDistillery v0.1.14: a local name or parameter shadowing an import is no longer taken for the import (1.7.0)
- [x] LogicDistillery v0.1.15: deeply nested source is refused instead of crashing the module (1.10.1)
- [x] Excel: code that reads or writes a cell, linked to its formula
      ([spreadsheets.md, step 2](design/spreadsheets.md#step-2-code-that-reads-or-writes-cells), 1.8.0)
- [ ] Excel templates (`.xltx`, `.xltm`): asked LogicDistillery, no answer yet

## Callers

See [callers.md](design/callers.md).

- [x] Java, C# and T-SQL, in rule cards and prompts (1.0.0)
- [x] Supertypes followed, so inherited calls resolve (1.1.0)
- [x] Several names per query; **May also be called by** for unresolved calls (1.2.0)
- [x] PostgreSQL and MySQL (1.3.0)
- [x] TypeScript; each rule keeps only the calls resolved to its own file (1.6.0)
- [x] Python, through type hints, once real output from a typed project is worth listing
      ([sql-dialects.md, Later](design/sql-dialects.md#later), 1.8.0)
- [x] JavaScript, once LogicDistillery resolves most of its calls (1.8.0)
- [x] SQL run from application code (Java, Python, TypeScript) as callers of procedures and tables (1.8.0)

## Trusting the AI (determinism index)

See [determinism-index.md](design/determinism-index.md).

- [x] References in AI text marked confirmed or contradicted (1.4.0)
- [x] "x% deterministic" meter per view and per Ask answer, with a breakdown (1.4.0; renamed from "exact" in 1.5.1)
- [x] One number for the whole change (1.7.0)

## Risk filter

See [risk-filter.md](design/risk-filter.md).

- [x] Risk index, background scan, filter, Changes view icons (1.0.0)
- [x] Cosmetic-only commits rated low without AI (1.0.0)

## PR This CI (precomputed results)

See [ci-precompute.md](design/ci-precompute.md). Steps 1–5 shipped in 1.7.0 and step 6 (opt-in AI results) in 1.8.0.

- [x] Design, with decisions on retention, callers, hosts and settings
- [x] Step 1: headless runner (`pr-this-ci run`, `settings`) (1.7.0)
- [x] Step 2: signed bundles stored as git notes (`keygen`, `run --sign --note --push`, `verify`) (1.7.0)
- [x] Step 2: retention and reruns (`prune`, `backfill`) (1.7.0)
- [x] Step 3: the extension uses a bundle when one verifies, and computes locally otherwise (1.7.0)
- [x] Step 4: a Forgejo/Gitea workflow, then GitHub; publish `pr-this-ci` (1.7.0)
- [x] Step 5: scheduled mode for a self-hosted box, with no CI (mirrors) (1.7.0)
- [x] Step 6: AI results computed in CI, opt-in (1.8.0)

## Setting up local AI

See [local-ai-setup.md](design/local-ai-setup.md).

- [x] Design: guide the user through Ollama rather than shipping a model
- [ ] Step 1: recommended models, checked against the pseudocode bar
- [ ] Step 2: detect, pull with progress, configure, check
- [ ] Step 3: install Ollama, with consent (macOS, Windows, Linux)
- [ ] Step 4: walkthrough

## Dependency changes and known vulnerabilities

See [dependency-vulnerabilities.md](design/dependency-vulnerabilities.md).

- [x] Design: dependency changes on this machine; vulnerability check on OSV.dev only with consent, public packages only
      by default
- [x] Step 1: dependency changes, no network (npm, PyPI, Go, Cargo, NuGet) (1.11.0)
- [x] Step 2: vulnerability check on OSV.dev, with consent, granular settings and easy turn-off (1.11.0)
- [ ] Give the AI the dependency list and findings without changing the overview cache key
- [x] Step 3: more lock files (Maven, Gradle, yarn, pnpm) (unreleased)
- [ ] pnpm lockfile format 13, once pnpm settles it (opt-in in pnpm 12; the card says it isn't read)
- [ ] Gradle version catalogs (`libs.versions.toml`), for builds without dependency locking
- [ ] Step 4: local vulnerability database, so no package names leave the machine

## Other IDEs

Deferred; the order isn't decided. See [netbeans-plugin.md](design/netbeans-plugin.md).

- [ ] JetBrains
- [ ] NetBeans
