-- Run before going back to a release that ignores "isDeleted" on assignments, which would show and complete revoked ones.
DELETE FROM "daily_challenge_assignments" a
USING "daily_challenges" c
WHERE a."challengeId" = c."id" AND c."isDeleted" AND NOT a."completed" AND a."isDeleted" AND a."deletedAt" = c."deletedAt";
