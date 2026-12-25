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
-- If the guard below raises, Prisma records this migration as failed and every later `migrate deploy` stops with
-- P3009. Soft-delete the extra future challenges, then run this and deploy again:
-- IF THE GUARD FAILS: npx prisma migrate resolve --rolled-back 20261224000001_daily_challenge_one_per_day
--
-- Rollback after it applied, in order. `migrate resolve --rolled-back` refuses an applied migration (P3012), so the
-- history row is deleted instead; a later `migrate deploy` then re-creates the index from its own next UTC day, so
-- days the old app wrote while rolled back stay outside it. The older app ignores soft-deleted assignments, so the
-- open assignments a retire revoked are deleted; completed ones were never revoked and stay.
-- ROLLBACK SQL: DROP INDEX IF EXISTS "daily_challenges_one_active_per_day_key";
-- ROLLBACK SQL: DELETE FROM "daily_challenge_assignments" a USING "daily_challenges" c WHERE a."challengeId" = c."id" AND c."isDeleted" = true AND a."isDeleted" = true AND a."completed" = false AND a."deletedAt" = c."deletedAt";
-- ROLLBACK HISTORY SQL: DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261224000001_daily_challenge_one_per_day';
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
