# pgSentry

> **PostgreSQL Migration Safety Checker**

A CLI tool that parses PostgreSQL migration files, identifies the exact lock mode each DDL statement acquires, flags dangerous patterns that can cause production downtime, and suggests safer rewrites.

[![Build](https://github.com/divyal-11/pg-sentry/actions/workflows/migration-check.yml/badge.svg)](https://github.com/divyal-11/pg-sentry/actions)

---

## The Problem

Postgres DDL statements acquire table-level locks — most commonly `ACCESS EXCLUSIVE` — which blocks **all reads and writes** until the statement completes. ORMs (Prisma, TypeORM, Drizzle) hide this entirely. A migration that looks like a one-liner can silently take down production.

```
-- This looks innocent. It will lock your orders table for minutes on any large dataset.
ALTER TABLE orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
```

pgSentry catches this *before* it hits production.

---

## Usage

```bash
# Analyze a single migration file
npx pgsentry check migrations/0007_add_status.sql

# Analyze a whole directory
npx pgsentry check migrations/

# Machine-readable output for CI
npx pgsentry check migrations/ --json

# Fail CI on critical findings
npx pgsentry check migrations/ --fail-on critical

# Size-aware analysis (adjusts risk based on actual table row counts)
npx pgsentry check migrations/ --db-url postgres://user:pass@host:5432/db

# Print the lock-mode reference table
npx pgsentry docs
```

---

## Example Output

```
Analyzing migrations/0007_add_status_column.sql

⛔ CRITICAL  [not-null-default-rewrite]  Line 3
   ALTER TABLE orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';

   This statement acquires an ACCESS EXCLUSIVE lock and rewrites every
   row in `orders` to populate the default. On a large table, this will
   block all reads and writes for the full duration of the rewrite.

   Suggested rewrite:
   1) ALTER TABLE orders ADD COLUMN status TEXT;
   2) UPDATE orders SET status = 'pending' WHERE status IS NULL;  -- batched
   3) ALTER TABLE orders ALTER COLUMN status SET NOT NULL;

⚠️  WARNING  [missing-lock-timeout]  File-level
   No `SET lock_timeout` found before DDL statements.

Summary: 1 critical, 1 warning, 0 safe
Exit code: 1
```

---

## Install

```bash
npm install -g pgsentry
# or
npx pgsentry check migrations/
```

---

## Rules

| Rule | Risk | What it catches |
|---|---|---|
| `not-null-default-rewrite` | 🔴 Critical | `ADD COLUMN NOT NULL DEFAULT` causing full table rewrite |
| `index-without-concurrently` | 🔴 Critical | `CREATE INDEX` without `CONCURRENTLY` |
| `column-type-change` | 🔴 Critical | `ALTER COLUMN TYPE` causing full table rewrite |
| `unvalidated-check-constraint` | 🔴 Critical | `ADD CONSTRAINT CHECK` without `NOT VALID` |
| `drop-column-without-deploy-coordination` | 🟡 Warning | `DROP COLUMN` without app coordination |
| `missing-lock-timeout` | 🟡 Warning | No `SET lock_timeout` before DDL |
| `foreign-key-without-not-valid` | 🟡 Warning | `ADD FOREIGN KEY` without `NOT VALID` |
| `rename-column-or-table` | 🟡 Warning | `RENAME` as a breaking change |

See [`docs/LOCK_MODES.md`](docs/LOCK_MODES.md) for the full PostgreSQL lock mode reference.

---

## How It Works

pgSentry uses **`pgsql-parser`** — a Node.js binding to `libpg_query`, PostgreSQL''s own parser compiled to WebAssembly. This produces a real AST, not regex matches, which means:

- It handles string literals, comments, and nested parentheses correctly
- It catches constructs that regex-based tools miss (e.g. `ADD COLUMN ... COLLATE ...  NOT NULL DEFAULT ...`)
- The AST node types mirror Postgres internals, so rule logic maps directly to pg source

---

## Tech Stack

- **TypeScript + Node.js**
- `pgsql-parser` (libpg_query — Postgres''s own parser)
- `commander` for CLI
- `chalk` + `cli-table3` for terminal output
- `pg` for live DB connection (size-aware mode)
- `vitest` for tests

---

## License

MIT
