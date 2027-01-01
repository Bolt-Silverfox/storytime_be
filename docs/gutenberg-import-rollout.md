# Gutenberg import: rollout and rollback

Imported public-domain stories carry `sourceName` and `sourceUrl`. Public
responses hide those two fields only through the source mask
(`PublicCreditInterceptor` and `maskSourceFieldsForPublic`, PR #764; rules in
`docs/story-provenance.md`). This guide is about keeping every reader behind
that mask.

## What the mask covers

The interceptor runs in each API process on every HTTP response, except
requests whose path matches `/admin` or `/api/vN/admin` (regex
`^(?:\/api\/v\d+)?\/admin(?:[/?#]|$)`, case-insensitive). The 75 routes under
`src/admin` are therefore unmasked by design; they are admin-only. Responses
written with `@Res()`, websockets, queue payloads and logs are not covered.

An instance running a build without the mask returns both fields unmasked on
every path in the table below that returns them. Mixed-version serving is the
operational risk. Unpublishing reduces it only on paths that filter on
`isPublished`.

## Rollout order

1. Deploy a build that contains the mask to every instance that serves public
   traffic.
2. Verify on each instance: a public response for a `PD-US` story returns
   `sourceName` and `sourceUrl` as `null`, and the same story under
   `/admin/...` still shows them.
3. Only then publish an imported story. The importer writes stories
   unpublished; keep them so until step 2 is done.
   `prisma/seeds/stories.seed.ts` does not set `isPublished`, so seeded stories
   are published by default; do not seed stories with source fields before
   step 2.

## Which routes return source fields

Sweep of all 330 HTTP routes (62 controllers). Story, guest and
parent-favourites routes (68) were read handler by handler down to the query or
mapper. The other 187 non-admin routes (auth, user, kid, payment, voice,
reports, rewards, story buddies, notifications and others) were checked by
searching their services and repositories for story relations and story
service calls: voice audio, reports (questions), story buddies (title only) and
achievements (counts) touch stories, and none returns a story row. Those 187
handlers were not each read.

Routes that return a story row, so `sourceName` and `sourceUrl` can be present:

| Route | Hides unpublished stories |
| --- | --- |
| `GET /stories/:id` | yes (404) |
| `GET /stories`, `GET /stories/homepage/parent` | yes |
| `GET /stories/library/:kidId/continue-reading`, `.../completed`, `GET /stories/user/library/continue-reading`, `.../completed` | yes, in builds that include the progress filter (#773); an older build may not |
| `GET /stories/library/:kidId/downloads`, `GET /stories/favorites/:kidId` | yes |
| `GET /stories/recommendations/top-picks`, `GET /stories/top-picks-from-us` | yes, but these are cached raw (see below) |
| `GET /stories/recommendations/kid/:kidId` (signed-in parent's recommendation list) | **no**: filters on `kidId` and the recommendation's own `isDeleted`, joins the current story with `story: true` and returns it whole. A recommendation created while the story was published keeps returning the full row, source fields included, after the story is unpublished or deleted |
| `GET /stories/daily-challenge`, `.../daily-challenge/today`, `.../daily-challenge/kid/:kidId/week` | **no** (`story: true`) |
| `GET /stories/auth/restrict/:kidId` | **no**: filters on `kidId` only and spreads the full story |
| `POST /stories/recommend` | rejects an unpublished story; returns the recommendation with `story: true` |
| `GET /guest/stories/:storyId` | yes; explicit fields, masked by the same helper in the controller. A build without #764 returned the stored values here |
| `PATCH /stories/:id`, `DELETE /stories/:id`, `POST /stories/:id/undo-delete` | the caller's own generated story, or any story for an admin |
| `POST /stories`, `POST /stories/generate`, `POST /stories/generate/kid/:kidId`, `GET /stories/library/:kidId/created` | full rows of generated or created stories; no create or generate path sets source fields |

Routes that never return the source fields: `GET /guest/history`,
`GET /guest/progress/:storyId` and `GET /guest/stories/:storyId/access`
(explicit fields or a select without them), `POST/GET/DELETE /parent-favorites`
(mapped fields), `GET /stories/generate/jobs/:jobId/result` (explicit
transform), `GET /stories/daily-challenge/kid/:kidId` and
`.../assignment/:id` (assignment fields), story-path, progress and quota
routes, and the write routes for favourites, downloads, restrictions,
recommendation removal, daily-challenge set/assign/complete, images and
branches (they return the written row without the story).

## Cached responses

`GET /stories/recommendations/top-picks` (30 minutes) and
`GET /stories/top-picks-from-us` (24 hours) use `CacheInterceptor`, which
stores the handler output before the mask runs, so the cache holds raw rows.
Publishing or unpublishing a story clears only `admin:story:stats`. Story
create, update and delete clear `top-picks-from-us` but not
`recommendations:top-picks`. No endpoint clears either on demand.

The cache has two tiers: an in-memory tier in each instance and Redis. In
Redis, `IoredisStore` prefixes every key with `cache:v2:`, and Keyv adds its
default namespace `keyv:`, so the physical keys are:

- `cache:v2:keyv:recommendations:top-picks`
- `cache:v2:keyv:top-picks-from-us`

Deleting the logical names (`recommendations:top-picks`) in Redis removes
nothing. Restarting an instance empties only its in-memory tier, not Redis;
an instance that restarts while Redis still holds an entry reloads it.

## Publish toggle

`PATCH /admin/stories/:storyId/publish` flips `isPublished`; it does not set a
value. Read the story's current state before retrying a failed call.

## Rollback

Rollback to a build without the mask is safe only when every route above that
returns source fields is masked, filtered or out of service. Prefer keeping the
mask on every serving instance. If a rollback cannot wait, before the older
build serves traffic:

1. Unpublish every story with source fields and confirm each one is
   unpublished (the toggle note above).
2. Evict the cached top-picks entries, in this order:
   1. `redis-cli DEL cache:v2:keyv:recommendations:top-picks cache:v2:keyv:top-picks-from-us`
   2. Restart every instance to empty its in-memory tier.
   3. Verify: `redis-cli EXISTS cache:v2:keyv:recommendations:top-picks cache:v2:keyv:top-picks-from-us`
      returns `0` (or, if a request already refilled them, the cached rows
      contain no unpublished story id), and a request to both routes on each
      instance returns no unpublished story.

   Or wait 24 hours for both entries to expire.
3. Take out of service, or accept the exposure on, the routes that return full
   rows without a publication filter: `GET /stories/recommendations/kid/:kidId`,
   the three daily-challenge routes that include the story,
   `GET /stories/auth/restrict/:kidId`, and the continue-reading and completed
   lists if the target build lacks the #773 filter. `GET /guest/stories/:storyId`
   hides unpublished stories, so step 1 covers it.

Republish only after the mask is deployed and verified again. Nothing here
retracts a value that was already sent.
