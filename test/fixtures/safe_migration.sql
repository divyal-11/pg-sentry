-- Safe migration: add a nullable column (no default) — no table rewrite, brief ACCESS EXCLUSIVE
ALTER TABLE users ADD COLUMN middle_name TEXT;

-- Safe: drop index (brief lock, no data change)
DROP INDEX IF EXISTS idx_users_old_email;

-- Safe: set a variable before DDL (good practice)
SET lock_timeout = '5s';
SET statement_timeout = '30s';

-- Safe: create index CONCURRENTLY (no blocking writes, safe)
CREATE INDEX CONCURRENTLY idx_users_email ON users(email);
