-- Covers only the UTC days after the one it runs on: earlier days keep their several per-kid challenges.
-- If the guard raises: soft-delete the extra challenges, run
--   npx prisma migrate resolve --rolled-back 20261224000001_daily_challenge_one_per_day
-- and deploy again. To roll back after it applied (`resolve --rolled-back` refuses an applied migration, P3012):
-- ROLLBACK SQL: DROP INDEX IF EXISTS "daily_challenges_one_active_per_day_key";
-- ROLLBACK SQL: DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261224000001_daily_challenge_one_per_day';
DO $$
DECLARE
    cutoff date := (now() AT TIME ZONE 'UTC')::date + 1;
    clashes integer;
BEGIN
    SELECT count(*) INTO clashes FROM (
        SELECT 1 FROM "daily_challenges"
        WHERE "isDeleted" = false AND "challengeDate" >= cutoff
        GROUP BY "challengeDate"::date
        HAVING count(*) > 1
    ) AS duplicated_days;

    IF clashes > 0 THEN
        RAISE EXCEPTION 'daily_challenges has % day(s) from % on with more than one active challenge', clashes, cutoff;
    END IF;

    EXECUTE format(
        'CREATE UNIQUE INDEX IF NOT EXISTS "daily_challenges_one_active_per_day_key" '
        'ON "daily_challenges" (("challengeDate"::date)) '
        'WHERE "isDeleted" = false AND "challengeDate" >= %L::timestamp',
        cutoff
    );
END $$;
