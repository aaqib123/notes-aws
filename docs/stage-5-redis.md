# Stage 5: Redis caching and shared limits

## Goal

By the end of this stage, both API copies share one Redis server. It counts requests for both of them, which closes the hole you found in Stage 4, and it keeps fast copies of data that is read again and again, which takes work off Postgres. Expect this stage to take three to four hours.

### Read alongside

The “Rate-limit sign-in” section of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) tells you to use shared storage when you run more than one copy. This stage builds it. For caching, read the first page of AWS’s guide to [caching strategies](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Strategies.html): what it calls “lazy loading” is the pattern you use here.

## Concepts

### Redis

**Redis** is a server that keeps data in memory and answers in well under a millisecond. It stores values under keys, like a giant shared `Map`. Three features matter here:

- **Expiry.** Any key can have a **time to live** (TTL), after which Redis deletes it by itself.
- **Atomic commands.** Redis runs one command at a time, so two API copies can’t interrupt each other halfway. `INCR` adds one and returns the result, and no two callers ever get the same number.
- **Shared.** Every API copy sees the same data.

### What goes in Redis, and what doesn’t

Here is the test for this stage: **if Redis loses everything, nothing important may be lost.** Memory costs more than disk, and a restart empties it.

| Data | Holds | Expires after | If it is lost |
| --- | --- | --- | --- |
| `notes:<userId>` | Pages of the user’s note list | 60 seconds | The next request asks Postgres |
| `user:<userId>` | The user’s profile | 60 seconds | The next request asks Postgres |
| `rate:<name>` | A request counter | The length of its period | The count starts again |

Refresh tokens stay in Postgres. Many apps keep them in Redis, and that works, but losing them signs everyone out. They are also used only once every 15 minutes per user, so there is nothing to speed up.

### Caching

A **cache** is a fast copy of data that lives somewhere slower. Every request to this API runs a query for the signed-in user, and most requests are for the same list of notes that was shown a moment ago.

This lesson uses the **cache-aside** pattern:

1. Look in the cache. If the answer is there (a **hit**), return it.
2. If not (a **miss**), read the real data, save a copy in the cache, and return it.
3. When the data changes, delete the cached copy. This is called **invalidation**.

The hard part of caching is **stale** data: a copy that no longer matches the original. Step 3 prevents most of it. A small gap remains: a slow reader can fetch the old list just before a change, and save it just after the invalidation. The TTL is the safety net, because no copy can stay wrong for more than 60 seconds.

Be honest about what a cache gives you. Postgres answers these small queries in a millisecond or two, so on your laptop you will hardly notice a difference in speed. What changes is that most requests no longer reach the database at all. One database serves every copy of your API, so it is usually the first thing that can’t keep up.

### Failing open or closed

What should happen when Redis is down? It depends on the job:

- **The cache fails open.** Without it, every request goes to Postgres, which is slower but still correct.
- **Rate limits fall back.** Letting everyone guess passwords freely would be dangerous, and locking everyone out would be worse. So each copy goes back to counting in its own memory, as in Stage 4. A weaker limit beats both.

An app that stops because its cache stopped has gained a new way to break.

## Steps

Start from your finished, tagged Stage 4. Run npm commands inside `api/` and `docker compose` commands in `notes-aws/`.

### Step 1: Run Redis

In `docker-compose.yml`, make three changes. First, add the address of Redis to the `environment` list of the shared `x-api` block at the top:

```yaml
    - REDIS_URL=redis://redis:6379
```

Second, add this to the `depends_on` of the same block:

```yaml
    redis:
      condition: service_started
```

Third, add the service itself, next to `db`:

```yaml
  redis:
    image: redis:8-alpine
    command: redis-server --save "" --maxmemory 64mb --maxmemory-policy allkeys-lru
    ports:
      - "127.0.0.1:6379:6379"
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped
```

Redis can also save to disk, but `--save ""` switches that off, and there is no volume. Everything in it can be thrown away. When the 64 MB are full, `allkeys-lru` removes whatever has not been used for the longest time, which is what you want from a cache.

Start it and say hello. The answer should be `PONG`:

```bash
docker compose up -d redis
docker compose exec redis redis-cli ping
```

### Step 2: Connect from NestJS

Install **ioredis**, a Redis client for Node:

```bash
npm install ioredis
```

Add this line to `api/.env`:

```
REDIS_URL=redis://localhost:6379
```

And this one to the schema in `api/src/config.ts`, below `DATABASE_URL`:

```typescript
  REDIS_URL: z.url(),
```

Create `api/src/redis/redis.service.ts`. It is an ordinary ioredis client that Nest can inject and close:

```typescript
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { Env } from '../config.js';

/** The shared Redis connection. It reconnects by itself after a failure. */
@Injectable()
export class RedisService extends Redis implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  private failed = false;

  constructor(config: ConfigService<Env, true>) {
    super(config.get('REDIS_URL', { infer: true }), {
      // Fail at once while disconnected, and within half a second when Redis is stuck.
      enableOfflineQueue: false,
      commandTimeout: 500,
      maxRetriesPerRequest: 1,
    });
    // One line when it breaks and one when it is back, not one for every attempt.
    this.on('error', (error: NodeJS.ErrnoException) => {
      if (!this.failed) {
        this.failed = true;
        this.logger.error(`Redis is unavailable: ${error.message || error.code}`);
      }
    });
    this.on('ready', () => {
      this.failed = false;
      this.logger.log('Connected to Redis');
    });
  }

  onApplicationShutdown() {
    this.disconnect();
  }
}
```

The two time limits matter more than they seem to. A cache that makes people wait while it is broken is worse than no cache.

### Step 3: Share the rate limits

The rate limiter asks a **storage** object to count for it. The default one uses memory. Create `api/src/redis/redis-throttler-storage.ts`, which counts in Redis:

```typescript
import { Injectable } from '@nestjs/common';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import { RedisService } from './redis.service.js';

/** Counts requests for all copies of the API together. */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage {
  // Used while Redis is down: every copy then counts on its own again.
  private readonly memory = new ThrottlerStorageService();

  constructor(private readonly redis: RedisService) {}

  async increment(key: string, ttl: number, limit: number, blockDuration: number, name: string) {
    const counter = `rate:${name}:${key}`;
    try {
      const results = await this.redis
        .multi()
        .incr(counter)
        .pexpire(counter, ttl, 'NX')
        .pttl(counter)
        .exec();
      const totalHits = results![0][1] as number;
      const timeToExpire = Math.ceil((results![2][1] as number) / 1000);
      return { totalHits, timeToExpire, isBlocked: totalHits > limit, timeToBlockExpire: timeToExpire };
    } catch {
      return this.memory.increment(key, ttl, limit, blockDuration, name);
    }
  }
}
```

`multi()` sends the three commands as one unit. `NX` on the expiry means “only if there isn’t one yet”, so the period starts at the first request and later requests don’t extend it. This is called a **fixed window**.

Look at what is not there: reading the counter, adding one, and writing it back. Two copies doing that at the same moment would both write the same number, and a guess would go uncounted. It is the race from Stage 2 again, and the cure is the same: let the server do it in one step.

### Step 4: Write the cache

Create `api/src/redis/cache.service.ts`. `getOrLoad` is the whole cache-aside pattern in one method:

```typescript
import { Injectable } from '@nestjs/common';
import { RedisService } from './redis.service.js';

const TTL_SECONDS = 60;

/** Fast copies of data that lives in Postgres. When Redis is down, everything is a miss. */
@Injectable()
export class CacheService {
  constructor(private readonly redis: RedisService) {}

  /**
   * The cached value, or the result of load(), which is then cached. One group holds
   * several fields, so that one invalidate() removes them all. Null is never cached.
   * The value goes through JSON, so dates come back as strings.
   */
  async getOrLoad<T>(group: string, field: string, load: () => Promise<T | null>): Promise<Json<T> | null> {
    const cached = await this.attempt(() => this.redis.hget(group, field));
    if (cached) {
      return JSON.parse(cached) as Json<T>;
    }
    const value = await load();
    if (value === null) {
      return null;
    }
    const json = JSON.stringify(value);
    await this.attempt(() =>
      this.redis.multi().hset(group, field, json).expire(group, TTL_SECONDS, 'NX').exec(),
    );
    return JSON.parse(json) as Json<T>;
  }

  /** Call this after changing the original. */
  async invalidate(group: string): Promise<void> {
    await this.attempt(() => this.redis.del(group));
  }

  // RedisService has already logged that Redis is down.
  private async attempt<R>(command: () => Promise<R>): Promise<R | null> {
    try {
      return await command();
    } catch {
      return null;
    }
  }
}

/** What T looks like after a trip through JSON. */
export type Json<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Json<T[K]> } : T;
```

A user’s list has many pages, and one new note changes all of them. A Redis **hash** solves that: it is one key with many fields inside. Each page is a field, and deleting the key removes every page at once.

Create `api/src/redis/redis.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { CacheService } from './cache.service.js';
import { RedisThrottlerStorage } from './redis-throttler-storage.js';
import { RedisService } from './redis.service.js';

@Module({
  providers: [RedisService, CacheService, RedisThrottlerStorage],
  exports: [CacheService, RedisThrottlerStorage],
})
export class RedisModule {}
```

Now connect the rate limiter. In `api/src/app.module.ts`, add these imports:

```typescript
import { RedisModule } from './redis/redis.module.js';
import { RedisThrottlerStorage } from './redis/redis-throttler-storage.js';
```

and replace the whole `ThrottlerModule.forRoot([...]),` block. The limits are the same as before:

```typescript
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisThrottlerStorage],
      useFactory: (storage: RedisThrottlerStorage) => ({
        storage,
        throttlers: [
          // Per IP address, on every route.
          { name: 'default', ttl: minutes(1), limit: 100 },
          // Per email and IP address, wherever the request body names an email.
          {
            name: 'account',
            ttl: minutes(15),
            limit: 5,
            skipIf: (context) => !accountEmail(context.switchToHttp().getRequest()),
            getTracker: (req) => `${accountEmail(req)}|${normalizeIp(req.ip)}`,
          },
        ],
      }),
    }),
```

### Step 5: Cache the user and the note list

The guard looks up the user on every single request. In `api/src/users/users.repository.ts`, add the import, and replace the constructor and `findById()`:

```typescript
import { CacheService } from '../redis/cache.service.js';
```

```typescript
  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    private readonly cache: CacheService,
  ) {}
```

```typescript
  /** Runs on every request, so it is cached. A deleted user can get in for one more minute. */
  async findById(id: string): Promise<User | null> {
    const user = await this.cache.getOrLoad<User>(`user:${id}`, 'profile', async () => {
      const [row] = await this.db.select(columns).from(users).where(eq(users.id, id));
      return row ?? null;
    });
    return user && { ...user, createdAt: new Date(user.createdAt) };
  }
```

Read that comment again, because it is a real decision. In Stage 2, deleting a user locked them out at once. Now it can take a minute. For a notes app that is fine. For a bank, you would delete the cached copy together with the user, or not cache it. Every cache trades some freshness for speed, and somebody should decide how much.

In `api/src/notes/notes.service.ts`, add the import and a third constructor parameter:

```typescript
import { CacheService, type Json } from '../redis/cache.service.js';
```

```typescript
  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    private readonly storage: StorageService,
    private readonly cache: CacheService,
  ) {}
```

Replace `findAll()`. Each combination of `limit` and `offset` is one field in the user’s hash:

```typescript
  async findAll(ownerId: string, { limit, offset }: ListNotesQuery): Promise<Json<Note[]>> {
    const page = await this.cache.getOrLoad(listKey(ownerId), `${limit}:${offset}`, () =>
      this.db
        .select()
        .from(notes)
        .where(eq(notes.ownerId, ownerId))
        .orderBy(desc(notes.createdAt), desc(notes.id))
        .limit(limit)
        .offset(offset),
    );
    return page ?? [];
  }
```

Add the key at the bottom of the file:

```typescript
const listKey = (ownerId: string) => `notes:${ownerId}`;
```

Then invalidate it everywhere a note changes. Replace `create()` and `update()`:

```typescript
  async create(ownerId: string, dto: CreateNoteDto): Promise<Note> {
    const [note] = await this.db
      .insert(notes)
      .values({ ...dto, ownerId })
      .returning();
    await this.cache.invalidate(listKey(ownerId));
    return note;
  }

  async update(ownerId: string, id: string, dto: UpdateNoteDto): Promise<Note> {
    // One statement, no read before the write: a concurrent DELETE can't be undone.
    const [note] = await this.db
      .update(notes)
      .set({ ...dto, updatedAt: new Date() })
      .where(this.owned(ownerId, id))
      .returning();
    if (!note) {
      notFound();
    }
    await this.cache.invalidate(listKey(ownerId));
    return note;
  }
```

And in `remove()`, add this line just above `try {`:

```typescript
    await this.cache.invalidate(listKey(ownerId));
```

The order matters: the database first, the cache second. The other way round, a reader could refill the cache with the old list in between.

`create()` deletes the cached pages instead of adding the new note to them. Working out which pages move by one place is exactly the kind of clever code that goes wrong, while deleting twice does no harm.

Finally, both modules need the cache. In `api/src/users/users.module.ts`, add the import, and an `imports` line inside `@Module({`:

```typescript
import { RedisModule } from '../redis/redis.module.js';
```

```typescript
  imports: [RedisModule],
```

In `api/src/notes/notes.module.ts`, add the same import, and extend the list that is already there:

```typescript
  imports: [StorageModule, RedisModule],
```

### Step 6: Run the tests

In `api/vitest.config.ts`, add this line to `env`:

```typescript
      REDIS_URL: 'redis://localhost:1',
```

Nothing listens on port 1, so your tests now run without Redis, on purpose. They prove that the whole app still works while it is down: notes are still correct, and password guessing still stops at five.

```bash
npm test
```

You will see `Redis is unavailable` in the output, and all tests pass.

### Step 7: Run it and save your work

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 5: Redis for shared rate limits and caching"
git tag stage-5
git push origin main
git push origin stage-5
```

## Checkpoint

Run these in one terminal, in Git Bash or WSL on Windows.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
redis() { docker compose exec -T redis redis-cli "$@"; }
code() { curl -s -o /dev/null -w "%{http_code} " "$@"; }

# 1. The limit is shared: guess a password 8 times
for i in $(seq 8); do
  code -X POST $API/auth/token -H "$JSON" -d '{"email":"victim@example.com","password":"a wrong guess"}'
done; echo

# 2. Sign up, create three notes and list them twice
AUTH="Authorization: Bearer $(curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d "{\"email\":\"redis$(date +%s)@example.com\",\"password\":\"correct horse battery\"}" | field accessToken)"
USER_ID=$(curl -s $API/me -H "$AUTH" | field id)
for i in 1 2 3; do code -X POST $API/notes -H "$AUTH" -H "$JSON" -d "{\"title\":\"Note $i\"}"; done; echo
for i in 1 2; do curl -s $API/notes -H "$AUTH" | field length; done

# 3. Look at the cache
redis hkeys notes:$USER_ID
redis ttl notes:$USER_ID
redis --scan

# 4. A new note appears at once
code -X POST $API/notes -H "$AUTH" -H "$JSON" -d '{"title":"One more"}'
curl -s $API/notes -H "$AUTH" | field length

# 5. With the database stopped, the cache still answers what it knows
docker compose stop db
code $API/notes -H "$AUTH"; code "$API/notes?limit=7" -H "$AUTH"; echo
docker compose start db

# 6. With Redis stopped, everything still works
docker compose stop redis
curl -s -w " %{http_code} in %{time_total}s\n" $API/notes?limit=1 -H "$AUTH"
for i in $(seq 12); do
  code -X POST $API/auth/token -H "$JSON" -d '{"email":"victim2@example.com","password":"a wrong guess"}'
done; echo
docker compose start redis
```

You are done with Stage 5 when every item below is true:

- [ ] Step 1 shows five `401`s and then only `429`s, although the copies take turns
- [ ] `hkeys` shows `20:0`, which is the first page of 20 notes, and `ttl` prints a number up to 60
- [ ] The key list shows `notes:`, `user:` and `rate:` keys
- [ ] The new note is counted at once: step 4 prints `4`
- [ ] With the database stopped, the cached page returns `200`, and the page you never asked for returns `500`
- [ ] With Redis stopped, listing notes is still quick, and the limit falls back to ten guesses, five per copy
- [ ] `npm test` passes
- [ ] Your work is committed and tagged `stage-5`

If you repeat the Checkpoint, you will meet your own limits. Clear them with `docker compose exec redis redis-cli flushall`.

## Break it on purpose

1. **Watch it work.** Run `docker compose exec redis redis-cli monitor` in a second terminal, then list your notes twice. The first time you see `hget`, then `hset`; the second time only `hget`. Stop it with Ctrl+C.
2. **Forget to invalidate.** Remove the `invalidate` line from `create()` and rebuild. List your notes, add one, and list again: it is missing, and appears up to a minute later. Caching bugs often look like this, because the data is right but the user doesn’t see it. Undo the change.
3. **Lose everything.** Run `docker compose exec redis redis-cli flushall`. Nobody is signed out, no note is missing, and the next request fills the cache again. That is the test from the Concepts section.
4. **Poison the cache.** List your notes, then run `docker compose exec redis redis-cli hset notes:<your user id> 20:0 "[]"`. Your notes are “gone” until the minute is over. Anyone who can write to Redis controls what your API answers, which is why only the API may reach it on AWS.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `Config validation error: REDIS_URL` | The setting is missing from `api/.env`, `vitest.config.ts`, or the `x-api` block in Compose | Recheck Steps 1, 2 and 6 |
| `Redis is unavailable` with `ECONNREFUSED` in an API container | The container uses `localhost` as the Redis address | Set `REDIS_URL=redis://redis:6379` in the `x-api` block |
| `Nest can't resolve dependencies of the UsersRepository` or `NotesService` | `RedisModule` isn’t imported in that module | Recheck the end of Step 5 |
| Every request returns `429` | You used up a limit while testing. Restarting the API no longer helps, because Redis remembers | Run `docker compose exec redis redis-cli flushall` |
| New notes show up late | A missing `invalidate` call | Recheck `create()`, `update()` and `remove()` |
| Ten guesses are still allowed | `ThrottlerModule` still uses memory, or Redis is down | Recheck Step 4, and look for `Connected to Redis` in the log |

When this stage works, move on to [Stage 6](stage-6-kafka.md).

---

[Back to the overview](README.md)
