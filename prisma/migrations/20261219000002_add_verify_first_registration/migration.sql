-- Additive: a nullable column, set only by POST /api/v2/auth/register.
-- Rollback: ALTER TABLE "users" DROP COLUMN "verifyFirstRegisteredAt";
-- AlterTable
ALTER TABLE "users" ADD COLUMN     "verifyFirstRegisteredAt" TIMESTAMP(3);
