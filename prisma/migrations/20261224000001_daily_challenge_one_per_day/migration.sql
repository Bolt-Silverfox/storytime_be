-- One active daily challenge per UTC day ("challengeDate"::date; Prisma stores DateTime as UTC), enforced only from
-- the UTC day after this migration runs. Existing rows, including today's per-kid challenges, are not changed, so
-- no kid's history or in-progress challenge moves to another story. If a future day already holds two active
-- challenges the migration stops with an error and changes nothing; resolve those rows by hand and re-run.
-- CONCURRENTLY cannot run inside Prisma's migration transaction; only rows from tomorrow on are indexed, so the build is brief.
--
-- Before migrating, run read-only and keep the output:
--   SELECT count(*) FROM "daily_challenges";
--   SELECT count(*) FROM "daily_challenge_assignments";
--   SELECT "challengeDate"::time AS time_of_day, count(*) FROM "daily_challenges" GROUP BY 1 ORDER BY 2 DESC;
--   SELECT "challengeDate"::date AS day, count(*) FROM "daily_challenges"
--   WHERE "isDeleted" = false AND "challengeDate" >= (now() AT TIME ZONE 'UTC')::date + 1 GROUP BY 1 HAVING count(*) > 1;
-- STOP if any time_of_day other than 00:00:00 holds more than a handful of rows: the old job then ran in a non-UTC
-- server timezone and the UTC day boundaries in this release would shift existing challenges by a day.
-- The last query must return no rows.
--
-- Rollback, in order:
-- ROLLBACK SQL: DROP INDEX IF EXISTS "daily_challenges_one_active_per_day_key";
-- ROLLBACK CLI: npx prisma migrate resolve --rolled-back 20261224000001_daily_challenge_one_per_day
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
