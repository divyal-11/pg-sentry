-- Good: lock timeout set
SET lock_timeout = '3s';

-- Safe: nullable add column
ALTER TABLE users ADD COLUMN bio TEXT;

-- WARNING: drop column (app coordination needed)
ALTER TABLE users DROP COLUMN legacy_field;

-- CRITICAL: index without CONCURRENTLY
CREATE INDEX idx_users_created ON users(created_at);

-- WARNING: rename column (breaking change for running app instances)
ALTER TABLE users RENAME COLUMN username TO handle;

-- CRITICAL: foreign key without NOT VALID
ALTER TABLE posts ADD CONSTRAINT fk_posts_users FOREIGN KEY (user_id) REFERENCES users(id);
