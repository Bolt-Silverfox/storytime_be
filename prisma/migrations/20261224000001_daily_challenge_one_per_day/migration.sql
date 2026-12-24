-- One active daily challenge per UTC calendar day ("challengeDate"::date; Prisma stores DateTime as UTC).
-- Days that hold several active challenges (one per kid's story under the old job) collapse to one canonical
-- challenge: a published, non-deleted story first, then the most active assignments, then the lowest id.
-- Each kid keeps exactly one active assignment per day: completed first, then earliest completedAt,
-- earliest assignedAt, lowest id. Kept assignments move to the canonical challenge; the other challenges
-- and assignments are soft-deleted. No row is deleted, and every change is recorded in
-- "daily_challenge_dedup_backup" so the rollback below can undo it. Safe to re-run.
--
-- Dry run (read-only, run against production first and keep the output):
--   SELECT "challengeDate"::date AS day, count(*) AS active_challenges
--   FROM "daily_challenges" WHERE "isDeleted" = false
--   GROUP BY 1 HAVING count(*) > 1 ORDER BY 1;
--   SELECT a."kidId", c."challengeDate"::date AS day, count(*) AS active_assignments
--   FROM "daily_challenge_assignments" a JOIN "daily_challenges" c ON c."id" = a."challengeId"
--   WHERE a."isDeleted" = false AND c."isDeleted" = false
--   GROUP BY 1, 2 HAVING count(*) > 1 ORDER BY 2, 1;
--
-- Rollback (run in order, then deploy an app version that predates the one-per-day job):
-- ROLLBACK: DROP INDEX IF EXISTS "daily_challenges_one_active_per_day_key";
-- ROLLBACK: UPDATE "daily_challenge_assignments" AS a SET "challengeId" = b."fromChallengeId" FROM "daily_challenge_dedup_backup" AS b WHERE b."kind" = 'assignment_repointed' AND a."id" = b."rowId";
-- ROLLBACK: UPDATE "daily_challenge_assignments" AS a SET "isDeleted" = false, "deletedAt" = NULL FROM "daily_challenge_dedup_backup" AS b WHERE b."kind" = 'assignment_soft_deleted' AND a."id" = b."rowId";
-- ROLLBACK: UPDATE "daily_challenges" AS c SET "isDeleted" = false, "deletedAt" = NULL FROM "daily_challenge_dedup_backup" AS b WHERE b."kind" = 'challenge_soft_deleted' AND c."id" = b."rowId";
-- ROLLBACK: DELETE FROM "daily_challenge_dedup_backup";

CREATE TABLE IF NOT EXISTS "daily_challenge_dedup_backup" (
    "kind" TEXT NOT NULL,
    "rowId" TEXT NOT NULL,
    "fromChallengeId" TEXT,
    "toChallengeId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_challenge_dedup_backup_pkey" PRIMARY KEY ("kind","rowId")
);

INSERT INTO "daily_challenge_dedup_backup" ("kind", "rowId", "fromChallengeId", "toChallengeId")
SELECT 'challenge_soft_deleted', c."id", c."id", canon."id"
FROM "daily_challenges" AS c
JOIN (
    SELECT DISTINCT ON (dc."challengeDate"::date) dc."challengeDate"::date AS "day", dc."id"
    FROM "daily_challenges" AS dc
    LEFT JOIN "stories" AS s ON s."id" = dc."storyId"
    WHERE dc."isDeleted" = false
    ORDER BY dc."challengeDate"::date,
        (COALESCE(s."isPublished", false) AND NOT COALESCE(s."isDeleted", true)) DESC,
        (SELECT count(*) FROM "daily_challenge_assignments" AS a
         WHERE a."challengeId" = dc."id" AND a."isDeleted" = false) DESC,
        dc."id"
) AS canon ON canon."day" = c."challengeDate"::date
WHERE c."isDeleted" = false AND c."id" <> canon."id"
ON CONFLICT ("kind", "rowId") DO NOTHING;

INSERT INTO "daily_challenge_dedup_backup" ("kind", "rowId", "fromChallengeId", "toChallengeId")
SELECT 'assignment_soft_deleted', ranked."id", ranked."challengeId", NULL
FROM (
    SELECT a."id", a."challengeId",
        row_number() OVER (
            PARTITION BY a."kidId", c."challengeDate"::date
            ORDER BY a."completed" DESC, a."completedAt" ASC NULLS LAST, a."assignedAt" ASC, a."id" ASC
        ) AS "rank"
    FROM "daily_challenge_assignments" AS a
    JOIN "daily_challenges" AS c ON c."id" = a."challengeId"
    WHERE a."isDeleted" = false AND c."isDeleted" = false
) AS ranked
WHERE ranked."rank" > 1
ON CONFLICT ("kind", "rowId") DO NOTHING;

UPDATE "daily_challenge_assignments" AS a
SET "isDeleted" = true, "deletedAt" = CURRENT_TIMESTAMP
FROM "daily_challenge_dedup_backup" AS b
WHERE b."kind" = 'assignment_soft_deleted' AND a."id" = b."rowId" AND a."isDeleted" = false;

INSERT INTO "daily_challenge_dedup_backup" ("kind", "rowId", "fromChallengeId", "toChallengeId")
SELECT 'assignment_repointed', a."id", a."challengeId", b."toChallengeId"
FROM "daily_challenge_assignments" AS a
JOIN "daily_challenge_dedup_backup" AS b
    ON b."kind" = 'challenge_soft_deleted' AND b."rowId" = a."challengeId"
WHERE a."isDeleted" = false
ON CONFLICT ("kind", "rowId") DO NOTHING;

UPDATE "daily_challenge_assignments" AS a
SET "challengeId" = b."toChallengeId"
FROM "daily_challenge_dedup_backup" AS b
WHERE b."kind" = 'assignment_repointed' AND a."id" = b."rowId" AND a."challengeId" = b."fromChallengeId";

UPDATE "daily_challenges" AS c
SET "isDeleted" = true, "deletedAt" = CURRENT_TIMESTAMP
FROM "daily_challenge_dedup_backup" AS b
WHERE b."kind" = 'challenge_soft_deleted' AND c."id" = b."rowId" AND c."isDeleted" = false;

CREATE UNIQUE INDEX IF NOT EXISTS "daily_challenges_one_active_per_day_key"
    ON "daily_challenges" (("challengeDate"::date)) WHERE "isDeleted" = false;
