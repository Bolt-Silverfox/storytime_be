-- Additive: serves the case-insensitive account lookup (lower(email) = lower($1)).
-- Plain CREATE INDEX blocks writes to users while it builds (small table, so seconds); CONCURRENTLY cannot run inside Prisma's migration transaction.
-- Rollback: DROP INDEX IF EXISTS "users_email_lower_idx";
CREATE INDEX IF NOT EXISTS "users_email_lower_idx" ON "users" (lower("email"));
