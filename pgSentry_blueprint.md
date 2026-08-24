# pgSentry — PostgreSQL Migration Safety Checker
## Full Project Blueprint

---

## 1. Project Overview

**Name:** pgSentry

**One-liner:** A CLI tool that parses PostgreSQL migration files, identifies the exact lock mode each DDL statement acquires, flags dangerous patterns that can cause production downtime, and suggests safer rewrites.

**Problem statement:**
Postgres DDL statements (`ALTER TABLE`, `CREATE INDEX`, etc.) acquire table-level locks, most commonly `ACCESS EXCLUSIVE`, which blocks *all* reads and writes on the target table until the statement completes. On large tables, seemingly innocent migrations (e.g. adding a `NOT NULL` column with a default) can lock a table for minutes, queue every incoming query behind it, exhaust the connection pool, and cause a production outage. ORMs (Prisma, TypeORM, Sequelize, Drizzle, Knex) hide this lock behavior from developers entirely — a migration that looks like a one-line schema change can silently take down production.

**Who this is for:** Any backend team running Postgres migrations in CI/CD, especially teams without a dedicated DBA who don't have Postgres lock semantics memorized.

**Why this project (for portfolio/interview purposes):**
This is not a CRUD app. It requires genuinely understanding Postgres internals — MVCC, lock modes, table rewrites — not just gluing APIs together. The value isn't in the code being novel (similar tools like Squawk and pgfence exist) — it's in being able to explain, statement by statement, *why* a migration is dangerous. That understanding is the actual interview asset; the CLI is just the artifact that proves it.

---

## 2. Tech Stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript (Node.js) | Matches existing stack (LedgerCore, LoanFlex) |
| SQL Parsing | `pgsql-parser` (wraps `libpg_query`, Postgres's own parser compiled to C) | Real AST parsing, not regex — regex-based rule matching is fragile and easy for an interviewer to poke holes in |
| CLI Framework | `commander` | Standard, well-documented, easy flag/subcommand handling |
| Terminal Output | `chalk` (coloring) + `cli-table3` (tabular output) | Clean, readable CLI UX |
| Live DB Queries (Phase 3) | `pg` (node-postgres) | Already used in LedgerCore, so no new library to learn |
| Testing | `vitest` | Fast, modern, good TS support |
| CI Integration | GitHub Actions (`action.yml` + composite action) | Matches how real tools like Squawk integrate |
| Packaging | npm package, published as `pgsentry` with a `bin` entry | Makes it genuinely runnable via `npx pgsentry check`, not just cloneable |

---

## 3. Architecture Overview

```
migration.sql
     │
     ▼
┌─────────────────┐
│   Parser Layer   │  → uses pgsql-parser to produce AST
└─────────────────┘
     │
     ▼
┌─────────────────┐
│ Statement Extractor │ → walks AST, normalizes into
│                  │    { type, table, columns, raw }
└─────────────────┘
     │
     ▼
┌─────────────────┐
│   Rule Engine    │ → matches each statement against
│                  │    a registry of rules
└─────────────────┘
     │
     ▼
┌─────────────────┐
│  Risk Scorer     │ → optionally adjusts severity using
│  (optional DB)   │    live table row counts from pg_class
└─────────────────┘
     │
     ▼
┌─────────────────┐
│  Reporter/CLI    │ → colored terminal output, JSON mode,
│  Output          │    exit codes for CI
└─────────────────┘
```

---

## 4. Postgres Lock Mode Reference (must be built and understood in Phase 0)

This is the foundational knowledge the entire rule engine is built on. This should be written up as a standalone `docs/LOCK_MODES.md` file in the repo, and the person building this must be able to explain each row from memory in an interview.

| Statement | Lock Mode | Blocks |
|---|---|---|
| `ALTER TABLE ... ADD COLUMN ... NOT NULL DEFAULT <non-constant>` | ACCESS EXCLUSIVE | Reads + Writes (full table rewrite) |
| `ALTER TABLE ... ADD COLUMN ... DEFAULT <constant>` (PG 11+) | ACCESS EXCLUSIVE (brief, metadata-only) | Reads + Writes (briefly) |
| `ALTER TABLE ... ALTER COLUMN TYPE` | ACCESS EXCLUSIVE | Reads + Writes (full table rewrite) |
| `ALTER TABLE ... DROP COLUMN` | ACCESS EXCLUSIVE | Reads + Writes (brief, but breaks in-flight app instances referencing old schema) |
| `CREATE INDEX` (without CONCURRENTLY) | SHARE | Writes only, but for full index build duration |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCLUSIVE | Nothing blocking (safe, but can fail and leave invalid index) |
| `ALTER TABLE ... ADD CONSTRAINT ... CHECK` (without NOT VALID) | ACCESS EXCLUSIVE (during validation scan) | Reads + Writes for full table scan duration |
| `ALTER TABLE ... ADD CONSTRAINT ... CHECK ... NOT VALID` + separate `VALIDATE CONSTRAINT` | ACCESS EXCLUSIVE (brief) then SHARE UPDATE EXCLUSIVE | Minimal blocking |
| `ALTER TABLE ... ADD FOREIGN KEY` | SHARE ROW EXCLUSIVE | Writes on both tables during validation |
| `TRUNCATE` | ACCESS EXCLUSIVE | Reads + Writes |
| `DROP TABLE` / `RENAME TABLE` | ACCESS EXCLUSIVE | Reads + Writes |
| `VACUUM FULL` | ACCESS EXCLUSIVE | Reads + Writes |

**Key concept to understand deeply:** `ACCESS EXCLUSIVE` conflicts with *every other lock type*, including locks held by simple `SELECT` statements. So even a fast DDL statement can be stuck waiting behind a long-running query, and once it's queued, it *also* blocks every query that arrives after it (lock queue ordering) — this is how a "3-second" migration causes 45 minutes of downtime.

---

## 5. Detailed Rule Set (build these in Phase 2)

Each rule should be its own module in `src/rules/` and export: `id`, `title`, `riskLevel` (safe | warning | critical), `matches(statement): boolean`, `explain(statement): string`, `suggestRewrite(statement): string | null`.

### Rule 1: `not-null-default-rewrite`
- **Detects:** `ADD COLUMN` with `NOT NULL` and a non-constant `DEFAULT` (e.g. a function call), or on Postgres < 11 any default at all
- **Risk:** Critical
- **Rewrite suggestion:** Add column as nullable first, backfill in batches, then add `NOT NULL` via a separate `NOT VALID` + `VALIDATE CONSTRAINT` pair, or use a `CHECK` constraint pattern

### Rule 2: `index-without-concurrently`
- **Detects:** `CREATE INDEX` missing the `CONCURRENTLY` keyword
- **Risk:** Critical (on large tables), Warning (unknown table size)
- **Rewrite suggestion:** Add `CONCURRENTLY`, and note it cannot run inside a transaction block

### Rule 3: `column-type-change`
- **Detects:** `ALTER COLUMN ... TYPE ...` where the type change isn't a known no-rewrite-safe cast (e.g. `varchar(n)` increase)
- **Risk:** Critical
- **Rewrite suggestion:** Add new column, backfill, swap via view/rename, drop old column in a later migration

### Rule 4: `unvalidated-check-constraint`
- **Detects:** `ADD CONSTRAINT ... CHECK (...)` without `NOT VALID`
- **Risk:** Critical (on large tables)
- **Rewrite suggestion:** Split into `ADD CONSTRAINT ... NOT VALID` + separate `VALIDATE CONSTRAINT` migration

### Rule 5: `drop-column-without-deploy-coordination`
- **Detects:** `DROP COLUMN`
- **Risk:** Warning
- **Rewrite suggestion:** Ensure application code no longer references the column and has been fully deployed before dropping; recommend a multi-step deprecate → deploy → drop sequence

### Rule 6: `missing-lock-timeout`
- **Detects:** Migration file has no `SET lock_timeout` statement before DDL
- **Risk:** Warning
- **Rewrite suggestion:** Add `SET lock_timeout = '5s';` at the top of the migration so a stuck lock acquisition fails fast instead of queueing indefinitely and blocking all subsequent queries

### Rule 7: `foreign-key-without-not-valid`
- **Detects:** `ADD FOREIGN KEY` without `NOT VALID`
- **Risk:** Warning
- **Rewrite suggestion:** Same pattern as check constraints — add `NOT VALID`, validate separately

### Rule 8: `rename-column-or-table`
- **Detects:** `RENAME COLUMN` / `RENAME TO`
- **Risk:** Warning
- **Rewrite suggestion:** Flag as a breaking change requiring coordinated app deploy; renames are fast but break any code still referencing the old name

Each rule's `explain()` output should be written in plain language, e.g.:
> "This ADD COLUMN statement includes NOT NULL with a non-constant default. Postgres must rewrite every row in the table to populate the default value, holding an ACCESS EXCLUSIVE lock for the entire duration. On a large table, this can block all reads and writes for minutes."

---

## 6. CLI Commands & Flags

```bash
# Basic usage — analyze a single file
pgsentry check migrations/0007_add_status_column.sql

# Analyze a whole directory
pgsentry check migrations/

# Machine-readable output (for CI parsing)
pgsentry check migrations/ --json

# Fail CI on critical findings only
pgsentry check migrations/ --fail-on critical

# Size-aware analysis using a live DB
pgsentry check migrations/ --db-url postgres://user:pass@host:5432/db

# Show the full lock-mode reference table
pgsentry docs
```

**Example terminal output (Phase 4 target):**
```
Analyzing migrations/0007_add_status_column.sql

⛔ CRITICAL  [not-null-default-rewrite]  Line 3
   ALTER TABLE orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';

   This statement acquires an ACCESS EXCLUSIVE lock and rewrites every
   row in `orders` to populate the default. This will block all reads
   and writes on `orders` for the full duration of the rewrite.

   Suggested rewrite:
   1) ALTER TABLE orders ADD COLUMN status TEXT;
   2) UPDATE orders SET status = 'pending' WHERE status IS NULL; -- batched
   3) ALTER TABLE orders ALTER COLUMN status SET NOT NULL;

⚠️  WARNING  [missing-lock-timeout]  File-level
   No `SET lock_timeout` found before DDL statements.

Summary: 1 critical, 1 warning, 0 safe
Exit code: 1 (critical findings present)
```

---

## 7. Phased Build Plan

### Phase 0 — Foundation & Research
- [ ] Set up TypeScript project: `tsconfig.json`, `package.json`, build via `tsup` or `esbuild`
- [ ] Install and test `pgsql-parser`; confirm it can parse a sample `.sql` file into an AST
- [ ] Write `docs/LOCK_MODES.md` — the full lock reference table from Section 4, in your own words
- [ ] **Checkpoint:** be able to explain, without notes, why `ACCESS EXCLUSIVE` blocks even `SELECT` statements

### Phase 1 — SQL Parsing Engine
- [ ] Build `src/parser/parseFile.ts` — reads a `.sql` file, returns raw AST via `pgsql-parser`
- [ ] Build `src/parser/extractStatements.ts` — walks the AST and normalizes each DDL node into:
  ```ts
  interface ParsedStatement {
    type: 'ADD_COLUMN' | 'CREATE_INDEX' | 'ALTER_COLUMN_TYPE' | ...;
    table: string;
    columns?: string[];
    raw: string;
    line: number;
  }
  ```
- [ ] Handle multi-statement files (split on `;`, respecting string literals/comments)
- [ ] **Checkpoint:** running the parser on a 10-statement sample migration file produces correct structured output for every statement

### Phase 2 — Rule Engine
- [ ] Define the `Rule` interface (see Section 5)
- [ ] Implement all 8 rules listed in Section 5 as separate files under `src/rules/`
- [ ] Build `src/engine/runRules.ts` — runs every rule against every parsed statement, collects findings
- [ ] Write unit tests per rule using known dangerous/safe SQL snippets
- [ ] **Checkpoint:** for each rule, write out (in your own words, in a doc or in interview-prep notes) the Postgres mechanism it's protecting against

### Phase 3 — Table-Size-Aware Risk Scoring
- [ ] Build `src/db/getTableStats.ts` — connects via `pg`, queries `pg_class.reltuples` (approximate row count) for a given table
- [ ] Add `--db-url` flag; when present, adjust risk level (e.g. downgrade `not-null-default-rewrite` from critical to warning if the table has under ~1000 rows)
- [ ] Define and document your size thresholds (e.g. <10k rows = low risk, 10k–1M = warning, >1M = critical) with reasoning
- [ ] **Checkpoint:** demo the same migration file producing different risk levels against a small vs. large test table

### Phase 4 — CLI Output & UX
- [ ] Build the colored terminal reporter (`chalk` + `cli-table3`) matching the example output in Section 6
- [ ] Add `--json` flag producing a structured findings array
- [ ] Add `--fail-on <safe|warning|critical>` flag controlling process exit code
- [ ] Add `pgsentry docs` command that prints the lock-mode reference table
- [ ] **Checkpoint:** full `pgsentry check` run against a realistic multi-statement migration file looks clean and readable

### Phase 5 — CI Integration
- [ ] Write `action.yml` (composite GitHub Action) wrapping the CLI
- [ ] Write an example `.github/workflows/migration-check.yml` showing it running on PRs that touch a `migrations/` path
- [ ] (Optional) Post findings as a PR comment using the GitHub API
- [ ] **Checkpoint:** working demo repo (can even be LedgerCore or LoanFlex) with the Action wired up and visibly catching a deliberately dangerous test migration

### Phase 6 — ORM Awareness (stretch goal)
- [ ] Add an extractor for one ORM format you already use — e.g. Prisma's generated SQL migrations, or raw `node-pg-migrate` files from LedgerCore
- [ ] **Checkpoint:** run pgSentry directly against a real migration file from LedgerCore and confirm it produces sensible findings

### Phase 7 — Tests & Docs
- [ ] Full unit test coverage for parser, rule engine, and risk scorer
- [ ] Write the README with: problem statement, install instructions, example output (screenshot or terminal capture), and a condensed version of the lock-mode table
- [ ] Write a short "How it works" doc explaining the AST-based approach vs. regex, and why that matters

### Phase 8 — Packaging & Deploy
- [ ] Add a `bin` entry to `package.json` so it works via `npx pgsentry`
- [ ] Publish to npm (even as a scoped/unlisted package is fine for portfolio purposes)
- [ ] Final repo cleanup: LICENSE, CONTRIBUTING (optional), badges (build status, npm version)

---

## 8. Interview-Readiness Checklist (parallel track, not a phase)

Before calling this resume-ready, you should be able to answer these cold, without looking at the code:

1. Why does `ALTER TABLE ... ADD COLUMN ... NOT NULL DEFAULT x` lock the whole table, and how does Postgres 11+ optimize the constant-default case?
2. What does `ACCESS EXCLUSIVE` conflict with, and why does that make lock *queueing* dangerous, not just the lock duration itself?
3. Why is `CREATE INDEX CONCURRENTLY` safer, and what's the tradeoff (it can fail and leave an invalid index behind)?
4. Why does splitting a `CHECK` constraint into `NOT VALID` + `VALIDATE CONSTRAINT` reduce locking?
5. Why did you choose a real SQL parser (`libpg_query`) instead of regex — what specifically would regex get wrong?
6. What's a limitation of your tool as built (e.g. it doesn't catch app-level breaking changes, only lock-level danger)?

---

## 9. Suggested Repo Structure

```
pgsentry/
├── src/
│   ├── parser/
│   │   ├── parseFile.ts
│   │   └── extractStatements.ts
│   ├── rules/
│   │   ├── notNullDefaultRewrite.ts
│   │   ├── indexWithoutConcurrently.ts
│   │   ├── columnTypeChange.ts
│   │   ├── unvalidatedCheckConstraint.ts
│   │   ├── dropColumn.ts
│   │   ├── missingLockTimeout.ts
│   │   ├── foreignKeyWithoutNotValid.ts
│   │   └── renameColumnOrTable.ts
│   ├── engine/
│   │   └── runRules.ts
│   ├── db/
│   │   └── getTableStats.ts
│   ├── reporter/
│   │   ├── terminalReporter.ts
│   │   └── jsonReporter.ts
│   └── cli.ts
├── docs/
│   └── LOCK_MODES.md
├── test/
│   └── rules/ (one test file per rule)
├── action.yml
├── .github/workflows/migration-check.yml
├── package.json
├── tsconfig.json
└── README.md
```

---

## 10. Sample Test Migration Files (build these first for testing)

Create a `test/fixtures/` folder with:
- `safe_migration.sql` — only safe operations (e.g. `ADD COLUMN` nullable, no default)
- `critical_migration.sql` — deliberately dangerous (the `NOT NULL DEFAULT` example, missing `CONCURRENTLY`)
- `mixed_migration.sql` — combination, to test multi-statement file handling correctly attributes findings to the right line
