# Stage 5: Redis caching

## Goal

By the end of this stage, both API copies share one Redis server. It keeps refresh tokens, which fixes the random sign-outs from Stage 4, it makes repeated requests faster, and it limits how many requests one user, or one attacker, can make. Expect this stage to take three to four hours.

### Read alongside

The “Rate-limit sign-in” section of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) uses the `@nestjs/throttler` package, and its refresh token store has the same job as the one you replace here. This lesson counts requests by hand, because the counting is only a few Redis commands and worth seeing once. For a real product, use the package.

## Concepts

### Redis

**Redis** is a server that keeps data in memory and answers in well under a millisecond. It stores values under keys, like a giant shared `Map`. Three features matter here:

- **Expiry.** Any key can have a **time to live** (TTL), after which Redis deletes it by itself.
- **Atomic commands.** Redis runs one command at a time, so two API copies can’t interrupt each other halfway. `INCR` adds one and returns the result, and no two callers ever get the same number.
- **Shared.** Every API copy sees the same data.

### What goes in Redis, and what doesn’t

Memory is limited and costs more than disk, so Redis holds small, short-lived data, and MinIO stays the home of everything that must last.

| Key | Holds | Expires after | If it is lost |
| --- | --- | --- | --- |
| `notes:<userId>` | A copy of the user’s note list | 60 seconds | The next request reads MinIO |
| `user:<userId>` | A copy of the user’s profile | 60 seconds | The next request reads MinIO |
| `refresh-token:<hash>` | A refresh token record | 30 days | That user logs in again |
| `rate:<name>` | A request counter | 60 seconds | The count starts again |

### Caching

A **cache** is a fast copy of data that lives somewhere slower. Listing 40 notes takes 41 calls to MinIO: one to list the keys and one per note. Reading a cached list takes a single Redis call.

This lesson uses the **cache-aside** pattern:

1. Look in the cache. If the answer is there (a **hit**), return it.
2. If not (a **miss**), read the real data, save a copy in the cache, and return it.
3. When the data changes, delete the cached copy. This is called **invalidation**.

The hard part of caching is **stale** data: a copy that no longer matches the original. Step 3 prevents most of it. A small gap remains: a slow reader can fetch the old list just before a change, and save it just after the invalidation. The TTL is the safety net, because no copy can stay wrong for more than 60 seconds.

### Failing open or closed

What should happen when Redis is down? It depends on the job:

- **The cache fails open.** Without it, the API is slower but still correct, so it carries on.
- **Refresh tokens fail closed.** If the API can’t check a token, it must refuse it.
- **Rate limits fail open here.** The alternative is locking everyone out whenever Redis has a problem. A bank might choose differently.

### Rate limiting

A **rate limit** caps how many requests are allowed in a period. This lesson uses a **fixed window**: count requests under a key that expires after 60 seconds, and refuse once the count passes the limit. The status code is `429 Too Many Requests`.

| Limit | Counted per | Protects against |
| --- | --- | --- |
| 100 requests a minute | Signed-in user | One user overloading the app |
| 20 sign-ups and logins a minute | Client address | One machine trying many accounts |
| 5 logins a minute | Email | Many machines guessing one account’s password |

The last limit has a cost: an attacker can use it to keep someone from logging in for as long as they keep trying. Real products soften this with captchas or a second factor.

## Steps

All paths are relative to `notes-aws/`. Start from your finished, tagged Stage 4.

### Step 1: Run Redis

Add this line to `.env`, and the same line to `.env.example`:

```
REDIS_URL=redis://localhost:6379
```

In `docker-compose.yml`, make three changes. First, give both API copies the Redis address, and make them wait for it. The shared block at the top becomes:

```yaml
# Shared by both API copies.
x-api: &api
  build: ./api
  env_file:
    - .env
  environment:
    - PORT=3000
    - S3_ENDPOINT=http://minio:9000
    - REDIS_URL=redis://redis:6379
  depends_on:
    minio:
      condition: service_healthy
    redis:
      condition: service_healthy
  healthcheck:
    test: ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
    interval: 10s
    timeout: 3s
    retries: 3
  restart: unless-stopped
```

Second, add the service itself, next to `minio`:

```yaml
  redis:
    image: redis:8-alpine
    command: redis-server --appendonly yes
    ports:
      - "127.0.0.1:6379:6379"
    volumes:
      - redis-data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped
```

Third, add its volume at the bottom:

```yaml
volumes:
  minio-data:
  redis-data:
```

`--appendonly yes` makes Redis also write every change to disk, so restarting it doesn’t sign everyone out.

Start it and say hello. The answer should be `PONG`:

```bash
docker compose up -d redis
docker compose exec redis redis-cli ping
```

### Step 2: Connect from NestJS

Install **ioredis**, a Redis client for Node:

```bash
cd api
npm install ioredis
```

Add this line at the end of `api/src/config.ts`:

```typescript
export const redisUrl = () => required('REDIS_URL');
```

Create `api/src/redis/redis.service.ts`. It is an ordinary ioredis client that Nest can inject and close.

```typescript
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { redisUrl } from '../config.js';

/** The shared Redis connection. It reconnects by itself after a failure. */
@Injectable()
export class RedisService extends Redis implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);

  constructor() {
    // Fail within half a second when Redis is down, rather than keep users waiting.
    super(redisUrl(), { commandTimeout: 500, maxRetriesPerRequest: 1 });
    // Without a listener, a lost connection would only be reported as noise.
    this.on('error', (error) => this.logger.error(`Redis: ${error.message}`));
  }

  onApplicationShutdown() {
    this.disconnect();
  }
}
```

Create `api/src/redis/cache.service.ts`. `getOrLoad` is the whole cache-aside pattern in one method. A Redis error is logged and then treated as a miss, which is what “failing open” means in code.

```typescript
import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from './redis.service.js';

const TTL_SECONDS = 60;

/** Fast copies of data that lives in storage. Works, only slower, when Redis is down. */
@Injectable()
export class CacheService {
  private readonly logger = new Logger(CacheService.name);

  constructor(private readonly redis: RedisService) {}

  /** The cached value, or the result of load(), which is then cached. Null is never cached. */
  async getOrLoad<T>(key: string, load: () => Promise<T>): Promise<T> {
    const cached = await this.attempt(() => this.redis.get(key));
    if (cached) {
      return JSON.parse(cached) as T;
    }
    const value = await load();
    if (value !== null) {
      await this.attempt(() => this.redis.set(key, JSON.stringify(value), 'EX', TTL_SECONDS));
    }
    return value;
  }

  /** Call this after changing the original. */
  async invalidate(key: string): Promise<void> {
    await this.attempt(() => this.redis.del(key));
  }

  private async attempt<T>(command: () => Promise<T>): Promise<T | null> {
    try {
      return await command();
    } catch (error) {
      this.logger.warn(`Cache unavailable: ${(error as Error).message}`);
      return null;
    }
  }
}
```

Create `api/src/redis/rate-limit.service.ts`. `multi()` sends the three commands as one unit. `NX` on the expiry means “only if there isn’t one yet”, so the window starts at the first request and later requests don’t extend it.

```typescript
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { RedisService } from './redis.service.js';

const WINDOW_SECONDS = 60;

/** Counts requests per minute, across all copies of the API. */
@Injectable()
export class RateLimitService {
  private readonly logger = new Logger(RateLimitService.name);

  constructor(private readonly redis: RedisService) {}

  /** Counts one request under this name. Throws a 429 when it goes over the limit. */
  async hit(name: string, limit: number): Promise<void> {
    const key = `rate:${name}`;
    let count: number;
    let secondsLeft: number;
    try {
      const results = await this.redis
        .multi()
        .incr(key)
        .expire(key, WINDOW_SECONDS, 'NX')
        .ttl(key)
        .exec();
      count = results![0][1] as number;
      secondsLeft = results![2][1] as number;
    } catch (error) {
      // Redis is down. Serving without limits beats refusing everyone.
      this.logger.warn(`Rate limit skipped: ${(error as Error).message}`);
      return;
    }
    if (count > limit) {
      throw new HttpException(
        `Too many requests. Try again in ${secondsLeft} seconds.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
```

Create `api/src/redis/redis.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { CacheService } from './cache.service.js';
import { RateLimitService } from './rate-limit.service.js';
import { RedisService } from './redis.service.js';

@Module({
  providers: [RedisService, CacheService, RateLimitService],
  exports: [RedisService, CacheService, RateLimitService],
})
export class RedisModule {}
```

### Step 3: Move refresh tokens to Redis

In Stage 2 you wrote `RefreshTokenStore` as an abstract class, so that this day would be easy. Create `api/src/auth/redis-refresh-token.store.ts`:

```typescript
import { Injectable } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { RefreshTokenStore, type RefreshTokenRecord } from './refresh-token.store.js';

// As long as a refresh token can live, so these entries always outlast the tokens.
const REMEMBER_SECONDS = 30 * 24 * 60 * 60;

/** Refresh tokens shared by every copy of the API. Redis deletes them when they expire. */
@Injectable()
export class RedisRefreshTokenStore extends RefreshTokenStore {
  constructor(private readonly redis: RedisService) {
    super();
  }

  async save(record: RefreshTokenRecord) {
    await this.redis.set(tokenKey(record.id), JSON.stringify(record), 'PXAT', record.expiresAt);
  }

  async find(id: string) {
    const [record, usedAt] = await this.redis.mget(tokenKey(id), usedKey(id));
    if (!record) {
      return undefined;
    }
    return {
      ...(JSON.parse(record) as RefreshTokenRecord),
      usedAt: usedAt ? Number(usedAt) : null,
    };
  }

  /** NX means "only if it doesn't exist": of two simultaneous calls, one gets OK. */
  async markUsed(id: string) {
    const result = await this.redis.set(usedKey(id), Date.now(), 'EX', REMEMBER_SECONDS, 'NX');
    return result === 'OK';
  }

  async revokeFamily(familyId: string) {
    await this.redis.set(familyKey(familyId), 1, 'EX', REMEMBER_SECONDS);
  }

  async isFamilyRevoked(familyId: string) {
    return (await this.redis.exists(familyKey(familyId))) === 1;
  }
}

const tokenKey = (id: string) => `refresh-token:${id}`;
const usedKey = (id: string) => `refresh-token-used:${id}`;
const familyKey = (familyId: string) => `revoked-family:${familyId}`;
```

`markUsed` has the same shape as the sign-up race in Stage 3. “Read it, check it, write it” would leave a gap in which a thief and the real user could both spend the token. One command with `NX` leaves none.

### Step 4: Limit requests

Create `api/src/auth/rate-limit.guard.ts`. It runs after `AuthGuard`, so it knows who is calling.

```typescript
import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { RateLimitService } from '../redis/rate-limit.service.js';
import type { User } from '../users/user.model.js';

const REQUESTS_PER_MINUTE = 100;

/** Limits each signed-in user. Public routes have no user and are skipped. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(private readonly rateLimit: RateLimitService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context.switchToHttp().getRequest<Request & { user?: User }>();
    if (user) {
      await this.rateLimit.hit(`user:${user.id}`, REQUESTS_PER_MINUTE);
    }
    return true;
  }
}
```

Replace `api/src/auth/auth.controller.ts`, which now limits sign-ups and logins. The email is lowercased first, so `ADA@example.com` and `ada@example.com` share one counter.

```typescript
import { Body, Controller, HttpCode, Ip, Post } from '@nestjs/common';
import { RateLimitService } from '../redis/rate-limit.service.js';
import { AuthService } from './auth.service.js';
import { Public } from './decorators/public.decorator.js';
import { LoginDto, RefreshTokenDto, SignUpDto } from './dto/auth.dto.js';

const ATTEMPTS_PER_ADDRESS = 20;
const LOGINS_PER_EMAIL = 5;

@Public()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly rateLimit: RateLimitService,
  ) {}

  @Post('sign-up')
  async signUp(@Body() dto: SignUpDto, @Ip() ip: string) {
    await this.rateLimit.hit(`auth-address:${ip}`, ATTEMPTS_PER_ADDRESS);
    return this.authService.signUp(dto.email, dto.password);
  }

  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: LoginDto, @Ip() ip: string) {
    await this.rateLimit.hit(`auth-address:${ip}`, ATTEMPTS_PER_ADDRESS);
    await this.rateLimit.hit(`login:${dto.email.toLowerCase()}`, LOGINS_PER_EMAIL);
    return this.authService.login(dto.email, dto.password);
  }

  @Post('refresh')
  @HttpCode(200)
  refresh(@Body() dto: RefreshTokenDto) {
    return this.authService.refresh(dto.refreshToken);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Body() dto: RefreshTokenDto) {
    await this.authService.logout(dto.refreshToken);
  }
}
```

Replace `api/src/auth/auth.module.ts`. Swapping the token store is the one line promised in Stage 2, plus its imports. Nest runs global guards in the order they are listed, so `RateLimitGuard` comes second.

```typescript
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { jwtSecret } from '../config.js';
import { RedisModule } from '../redis/redis.module.js';
import { UsersModule } from '../users/users.module.js';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { PasswordService } from './password.service.js';
import { RateLimitGuard } from './rate-limit.guard.js';
import { RedisRefreshTokenStore } from './redis-refresh-token.store.js';
import { RefreshTokenStore } from './refresh-token.store.js';
import { TokenService } from './token.service.js';

@Module({
  imports: [
    RedisModule,
    UsersModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: jwtSecret(),
        signOptions: { expiresIn: '15m', issuer: 'notes-api', audience: 'notes-api' },
        verifyOptions: { issuer: 'notes-api', audience: 'notes-api' },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordService,
    TokenService,
    { provide: RefreshTokenStore, useClass: RedisRefreshTokenStore },
    // Global guards run in this order: first who you are, then how often you call.
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
  ],
})
export class AuthModule {}
```

You can now delete the `InMemoryRefreshTokenStore` class from `refresh-token.store.ts`, along with the `Injectable` import it used.

### Step 5: Cache the note list and the user

Replace `api/src/notes/notes.service.ts`. Compared with Stage 3, `findAll` goes through the cache, and `create` and `remove` invalidate it.

```typescript
import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CacheService } from '../redis/cache.service.js';
import { StorageService } from '../storage/storage.service.js';
import { CreateNoteDto } from './dto/create-note.dto.js';
import type { Note } from './note.model.js';

@Injectable()
export class NotesService {
  constructor(
    private readonly storage: StorageService,
    private readonly cache: CacheService,
  ) {}

  /** The owner's notes, oldest first. */
  findAll(ownerId: string): Promise<Note[]> {
    return this.cache.getOrLoad(listKey(ownerId), () => this.loadAll(ownerId));
  }

  async findOne(ownerId: string, id: string): Promise<Note> {
    // The owner is part of the key, so someone else's note is simply not there.
    const note = await this.storage.get<Note>(noteKey(ownerId, id));
    if (!note) {
      throw new NotFoundException(`Note ${id} not found`);
    }
    return note;
  }

  async create(ownerId: string, dto: CreateNoteDto): Promise<Note> {
    const note: Note = {
      id: randomUUID(),
      ownerId,
      title: dto.title,
      content: dto.content,
      createdAt: new Date().toISOString(),
    };
    await this.storage.put(noteKey(ownerId, note.id), note);
    await this.cache.invalidate(listKey(ownerId));
    return note;
  }

  async remove(ownerId: string, id: string): Promise<void> {
    await this.findOne(ownerId, id); // S3 deletes silently, so check for the 404 first
    await this.storage.delete(noteKey(ownerId, id));
    await this.cache.invalidate(listKey(ownerId));
  }

  private async loadAll(ownerId: string): Promise<Note[]> {
    const keys = await this.storage.list(`notes/${ownerId}/`);
    const notes = await Promise.all(keys.map((key) => this.storage.get<Note>(key)));
    return notes
      .filter((note) => note !== null) // deleted between the list and the get
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

const noteKey = (ownerId: string, id: string) => `notes/${ownerId}/${id}.json`;
const listKey = (ownerId: string) => `notes:${ownerId}`;
```

The order in `create` matters: storage first, cache second. The other way round, a reader could refill the cache with the old list in between.

`create` deletes the cached list instead of adding the new note to it. Two copies adding notes at the same moment would overwrite each other’s version, while deleting twice does no harm.

`AuthGuard` looks up the user on every single request, which costs two storage reads. In `api/src/users/users.service.ts`, inject the cache and use it in `findById`. The hash is removed before anything is cached, so password hashes never reach Redis.

```typescript
  constructor(
    private readonly storage: StorageService,
    private readonly cache: CacheService,
  ) {}
```

```typescript
  /** Called on every request, so it is cached. Password hashes never are. */
  findById(id: string): Promise<User | null> {
    return this.cache.getOrLoad(`user:${id}`, async () => {
      const entry = await this.storage.get<{ email: string }>(idKey(id));
      const user = entry && (await this.findStored(entry.email));
      return user && user.id === id ? toUser(user) : null;
    });
  }
```

Add the import at the top of the same file:

```typescript
import { CacheService } from '../redis/cache.service.js';
```

Finally, in both `api/src/users/users.module.ts` and `api/src/notes/notes.module.ts`, import `RedisModule` and add it to the list:

```typescript
import { RedisModule } from '../redis/redis.module.js';
```

```typescript
  imports: [StorageModule, RedisModule],
```

### Step 6: Run it and save your work

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 5: Redis for refresh tokens, caching and rate limits"
git tag stage-5
git push origin main
git push origin stage-5
```

## Checkpoint

Run these in Git Bash or WSL on Windows.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
redis() { docker compose exec -T redis redis-cli "$@"; }

# 1. Log in once, then refresh six times in a row, each time with the newest token
curl -s -o /dev/null -X POST $API/auth/sign-up -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}'
TOKENS=$(curl -s -X POST $API/auth/login -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}')
FIRST=$(echo "$TOKENS" | field refreshToken)
for i in 1 2 3 4 5 6; do
  REFRESH=$(echo "$TOKENS" | field refreshToken)
  TOKENS=$(curl -s -X POST $API/auth/refresh -H "$JSON" -d "{\"refreshToken\":\"$REFRESH\"}")
  echo "$TOKENS" | cut -c 1-40
done
ADA=$(echo "$TOKENS" | field accessToken)
USER_ID=$(curl -s $API/me -H "Authorization: Bearer $ADA" | field id)

# 2. Reusing the very first token is still caught, by either copy
curl -s -X POST $API/auth/refresh -H "$JSON" -d "{\"refreshToken\":\"$FIRST\"}"; echo

# 3. Create 40 notes, then list them three times
for i in $(seq 40); do
  curl -s -o /dev/null -X POST $API/notes -H "Authorization: Bearer $ADA" -H "$JSON" \
    -d "{\"title\":\"Note $i\",\"content\":\"text\"}"
done
for i in 1 2 3; do
  curl -s -o /dev/null -w "%{time_total}s\n" $API/notes -H "Authorization: Bearer $ADA"
done

# 4. Look at the cache
redis ttl notes:$USER_ID
redis --scan

# 5. A new note appears at once: the second number is one higher
curl -s $API/notes -H "Authorization: Bearer $ADA" | field length
curl -s -o /dev/null -X POST $API/notes -H "Authorization: Bearer $ADA" -H "$JSON" \
  -d '{"title":"One more","content":"text"}'
curl -s $API/notes -H "Authorization: Bearer $ADA" | field length

# 6. Send 110 requests as one user
for i in $(seq 110); do
  curl -s -o /dev/null -w "%{http_code}\n" $API/me -H "Authorization: Bearer $ADA"
done | sort | uniq -c
curl -s $API/me -H "Authorization: Bearer $ADA"; echo

# 7. Guess a password seven times
for i in $(seq 7); do
  curl -s -o /dev/null -w "%{http_code} " -X POST $API/auth/login -H "$JSON" \
    -d '{"email":"bob@example.com","password":"a wrong guess"}'
done; echo
```

You are done with Stage 5 when every item below is true:

- [ ] All six refreshes return an `accessToken`, although the copies take turns
- [ ] The very first refresh token returns `Refresh token reused`
- [ ] The first listing is clearly slower than the next two
- [ ] `ttl` prints a number up to 60, and the key list shows `notes:`, `user:`, `refresh-token:` and `rate:` keys
- [ ] The note count goes up by one straight after creating a note
- [ ] Step 6 shows both `200` and `429`, and the message says how long to wait
- [ ] The guesses return `401` five times and then `429`
- [ ] Your work is committed and tagged `stage-5`

If you repeat the Checkpoint within a minute, you will hit your own limits. Wait, or clear Redis with `docker compose exec redis redis-cli flushall`.

## Break it on purpose

1. **Watch it work.** Run `docker compose exec redis redis-cli monitor` in a second terminal, then list your notes twice. The first time you see `get`, then `set`; the second time only `get`. Stop it with Ctrl+C.
2. **Stop Redis.** Run `docker compose stop redis`. Listing notes still works, but takes two to three seconds, because each cache and rate-limit call has to time out first. `/auth/refresh` and `/auth/login` return `500`, because they need the token store and it fails closed. Start it again with `docker compose start redis`, and the API reconnects by itself.
3. **Forget to invalidate.** Remove the `invalidate` call from `create` and rebuild. List your notes, add one, and list again: it is missing, and appears up to a minute later. Caching bugs often look like this, because the data is right but the user doesn’t see it. Revert the change.
4. **Poison the cache.** Run `docker compose exec redis redis-cli set notes:<userId> "[]"` with your user’s ID. Your notes are “gone” until the cache is cleared or a note changes. This key has no TTL, since you set it by hand, so it would stay forever. Delete it with `redis-cli del`. Anyone who can write to Redis controls what your API answers, which is why only the API may reach it on AWS.
5. **Restart everything.** Log in, run `docker compose restart`, and use the refresh token again. It still works, unlike in Stages 2 to 4.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `REDIS_URL must be set` at startup | The setting is missing from `.env` | Recheck Step 1 |
| `Redis: connect ECONNREFUSED 127.0.0.1:6379` in the api container | The container uses `localhost` as the Redis address | Set `REDIS_URL=redis://redis:6379` in the shared block of `docker-compose.yml` |
| `Nest can't resolve dependencies of the UsersService` | `RedisModule` isn’t imported in `UsersModule` | Recheck the end of Step 5 |
| Every request returns `429` | You used up the limit while testing | Wait a minute, or run `redis-cli flushall` |
| The rate limit never triggers | `RateLimitGuard` is listed before `AuthGuard`, so there is no user yet | Swap the two `APP_GUARD` lines |
| New notes show up late | A missing `invalidate` call | Recheck `create` and `remove` |
| Refreshing still fails half of the time | `InMemoryRefreshTokenStore` is still in use | Recheck the `useClass` line in Step 4 |

When this stage works, move on to [Stage 6](stage-6-kafka.md).

---

[Back to the overview](README.md)
