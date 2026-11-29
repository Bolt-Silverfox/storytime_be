-- Additive: count of wrong guesses against a code, so the reset claim enforces the cap in the same row lock.
-- Rollback: ALTER TABLE "tokens" DROP COLUMN "failedAttempts";
-- AlterTable
ALTER TABLE "tokens" ADD COLUMN "failedAttempts" INTEGER NOT NULL DEFAULT 0;
