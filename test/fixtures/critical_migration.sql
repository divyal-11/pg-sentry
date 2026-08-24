-- CRITICAL: NOT NULL with non-constant default → full table rewrite + ACCESS EXCLUSIVE lock
ALTER TABLE orders ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';

-- CRITICAL: no CONCURRENTLY → SHARE lock held for full index build
CREATE INDEX idx_orders_created_at ON orders(created_at);

-- CRITICAL: column type change → full table rewrite
ALTER TABLE products ALTER COLUMN price TYPE NUMERIC(12,4);

-- CRITICAL: check constraint without NOT VALID → full table scan under ACCESS EXCLUSIVE
ALTER TABLE orders ADD CONSTRAINT chk_status CHECK (status IN ('pending', 'complete', 'failed'));
