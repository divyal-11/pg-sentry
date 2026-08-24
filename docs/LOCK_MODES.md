# PostgreSQL Lock Mode Reference

> This document is the foundational knowledge that the pgSentry rule engine is built on.
> Every rule in `src/rules/` can be traced back to a specific lock mode and behavior described here.

---

## What are locks and why do they matter?

When Postgres executes a DDL statement, it acquires a **table-level lock** before doing any work.
This lock is held for the entire duration of the statement.
While that lock is held, **any other session that wants a conflicting lock must wait**.

The danger is not just the lock itself — it is **lock queueing**:
- A long-running `SELECT` is already holding an `ACCESS SHARE` lock on `orders`.
- Your migration needs `ACCESS EXCLUSIVE` on `orders` — it cannot start yet.
- It **queues** behind the SELECT.
- Every `SELECT` that arrives *after* the migration also queues behind it (lock queue is ordered).
- Result: your "3-second migration" causes 45 minutes of downtime because it serialized every query on that table behind it.

---

## Lock Mode Hierarchy

PostgreSQL has 8 lock modes, ordered from least to most restrictive:

| Mode | Conflicts with |
|---|---|
| `ACCESS SHARE` | `ACCESS EXCLUSIVE` only |
| `ROW SHARE` | `EXCLUSIVE`, `ACCESS EXCLUSIVE` |
| `ROW EXCLUSIVE` | `SHARE`, `SHARE ROW EXCLUSIVE`, `EXCLUSIVE`, `ACCESS EXCLUSIVE` |
| `SHARE UPDATE EXCLUSIVE` | `SHARE UPDATE EXCLUSIVE`, `SHARE`, `SHARE ROW EXCLUSIVE`, `EXCLUSIVE`, `ACCESS EXCLUSIVE` |
| `SHARE` | `ROW EXCLUSIVE`, `SHARE UPDATE EXCLUSIVE`, `SHARE ROW EXCLUSIVE`, `EXCLUSIVE`, `ACCESS EXCLUSIVE` |
| `SHARE ROW EXCLUSIVE` | `ROW EXCLUSIVE`, `SHARE UPDATE EXCLUSIVE`, `SHARE`, `SHARE ROW EXCLUSIVE`, `EXCLUSIVE`, `ACCESS EXCLUSIVE` |
| `EXCLUSIVE` | Everything except `ACCESS SHARE` |
| `ACCESS EXCLUSIVE` | **Everything** — including plain `SELECT` |

**Key insight:** `ACCESS EXCLUSIVE` conflicts with `ACCESS SHARE`, which is the lock held by a plain `SELECT`.
This means even a "fast" DDL statement can block all reads if it has to wait in the lock queue.

---

## DDL Statement Lock Reference

| Statement | Lock Mode | Table Rewrite? | Blocks | Notes |
|---|---|---|---|---|
| `ALTER TABLE ... ADD COLUMN` (nullable, no default) | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes briefly | Safe on PG 11+ — metadata-only |
| `ALTER TABLE ... ADD COLUMN ... DEFAULT <constant>` (PG 11+) | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes briefly | PG 11+ stores default in catalog, no rewrite |
| `ALTER TABLE ... ADD COLUMN ... NOT NULL DEFAULT <non-constant>` | `ACCESS EXCLUSIVE` | ✅ Yes | Reads + Writes for full rewrite duration | **HIGH RISK** on large tables |
| `ALTER TABLE ... ALTER COLUMN TYPE` | `ACCESS EXCLUSIVE` | ✅ Yes (usually) | Reads + Writes for full rewrite duration | Safe only if cast is unchecked (e.g. `varchar(50)→varchar(100)`) |
| `ALTER TABLE ... DROP COLUMN` | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes briefly | Fast, but breaks in-flight app code referencing old column |
| `ALTER TABLE ... SET NOT NULL` | `ACCESS EXCLUSIVE` | ❌ No (scan only) | Reads + Writes for full scan duration | Safe alternative: `NOT VALID` check constraint |
| `ALTER TABLE ... ADD CONSTRAINT ... CHECK (...)` | `ACCESS EXCLUSIVE` | ❌ No (scan only) | Reads + Writes for full scan duration | **HIGH RISK** on large tables |
| `ALTER TABLE ... ADD CONSTRAINT ... CHECK ... NOT VALID` | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes briefly | Safe — defers validation |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` | ❌ No | Writes only (reads still run!) | Safe pattern for large tables |
| `ALTER TABLE ... ADD FOREIGN KEY` | `SHARE ROW EXCLUSIVE` | ❌ No (scan on both tables) | Writes on both tables during validation | **HIGH RISK** on large tables |
| `ALTER TABLE ... ADD FOREIGN KEY ... NOT VALID` | `SHARE ROW EXCLUSIVE` | ❌ No | Writes briefly | Safe — validate separately |
| `CREATE INDEX` (without CONCURRENTLY) | `SHARE` | ❌ No | **Writes only** (reads still run!) for full build duration | Blocks INSERTs/UPDATEs for minutes on large tables |
| `CREATE INDEX CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | ❌ No | Nothing blocking | Safe, but: cannot run inside transaction; can fail leaving invalid index |
| `DROP INDEX` (without CONCURRENTLY) | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes briefly | Fast, but use `CONCURRENTLY` to be safe |
| `TRUNCATE` | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes | Instantaneous but total |
| `DROP TABLE` | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes | Instantaneous |
| `RENAME TABLE` / `RENAME COLUMN` | `ACCESS EXCLUSIVE` | ❌ No | Reads + Writes briefly | Fast, but breaks in-flight app code |
| `VACUUM FULL` | `ACCESS EXCLUSIVE` | ✅ Yes | Reads + Writes for full rewrite | Use regular `VACUUM` instead |

---

## Safer Patterns

### Adding a NOT NULL column with a default

**❌ Dangerous (PG < 11, or with function-call defaults):**
```sql
ALTER TABLE orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
```

**✅ Safe (multi-step):**
```sql
-- Step 1: Add nullable column (metadata-only, brief lock)
ALTER TABLE orders ADD COLUMN status TEXT;

-- Step 2: Backfill in batches (no lock held between batches)
UPDATE orders SET status = 'pending' WHERE id BETWEEN 1 AND 10000;
-- ... repeat in batches

-- Step 3: Add NOT NULL constraint via NOT VALID + VALIDATE (avoids full-scan under ACCESS EXCLUSIVE)
ALTER TABLE orders ADD CONSTRAINT chk_status_not_null CHECK (status IS NOT NULL) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT chk_status_not_null; -- SHARE UPDATE EXCLUSIVE only
```

### Creating an index without blocking writes

**❌ Dangerous:**
```sql
CREATE INDEX idx_orders_created ON orders(created_at);
```

**✅ Safe:**
```sql
CREATE INDEX CONCURRENTLY idx_orders_created ON orders(created_at);
-- Note: cannot run inside a transaction block (BEGIN/COMMIT)
```

### Adding a check constraint

**❌ Dangerous:**
```sql
ALTER TABLE orders ADD CONSTRAINT chk_status CHECK (status IN ('pending', 'complete'));
```

**✅ Safe:**
```sql
ALTER TABLE orders ADD CONSTRAINT chk_status CHECK (status IN ('pending', 'complete')) NOT VALID;
-- In a separate migration:
ALTER TABLE orders VALIDATE CONSTRAINT chk_status;
```

### Always set lock_timeout

Adding `SET lock_timeout = '5s'` at the top of every migration file ensures that if your DDL
cannot acquire its lock within 5 seconds (because a long query is holding a conflicting lock),
the migration **fails fast** rather than queuing indefinitely and blocking all subsequent queries.

```sql
SET lock_timeout = '5s';
SET statement_timeout = '30s';

-- your DDL here
```

---

## Interview Cheatsheet

1. **Why does `ADD COLUMN NOT NULL DEFAULT x` lock the table for a long time?**
   Postgres must rewrite every row to store the default value. This holds `ACCESS EXCLUSIVE` for the entire rewrite. On PG 11+ with a *constant* default, this is a metadata-only change — the default is stored in `pg_attribute`, not written to each row.

2. **Why is `ACCESS EXCLUSIVE` so dangerous even for fast operations?**
   Because it conflicts with `ACCESS SHARE` (held by plain `SELECT`). A fast DDL that has to *wait* for a long-running query still queues all subsequent queries behind it — this is the lock queueing problem.

3. **Why is `CREATE INDEX CONCURRENTLY` safer?**
   It uses `SHARE UPDATE EXCLUSIVE`, which only conflicts with other schema changes — not reads or writes. The tradeoff: it takes longer, cannot run in a transaction, and can leave an invalid index if interrupted.

4. **Why does `NOT VALID` + `VALIDATE CONSTRAINT` reduce risk?**
   `NOT VALID` adds the constraint without scanning existing rows (brief `ACCESS EXCLUSIVE`). `VALIDATE CONSTRAINT` scans rows under `SHARE UPDATE EXCLUSIVE`, which allows reads and only blocks other DDL — so production stays up.
