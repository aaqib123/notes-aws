# Stage 2: Multiple users

## Goal

By the end of this stage, users sign up and sign in with an email and password, every note belongs to the user who created it, and nobody can read or change anyone else’s notes. Every route requires a valid token unless it is explicitly marked public. You also limit how fast someone can guess passwords, and write your first automated tests. Expect this stage to take four to six hours.

Users and refresh tokens go into the Postgres database from Stage 1, so people stay signed in when the API restarts.

### Read alongside

This stage follows four sections of the official [NestJS REST API tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication): “Sign users in with JWTs”, “Rate-limit sign-in”, “Set security headers and CORS” and “Test it”. The first one is long and brings many ideas at once. Read the Concepts below before you start it. The section “Describe the API with OpenAPI” is a nice optional extra afterwards: it gives you a web page for trying out your API.

The `@nestjs/authentication` package does the security-sensitive work: hashing passwords, signing tokens and rotating them. Mistakes in that code are easy to make and hard to notice, so real projects use a package too. You write the parts around it, including the store that keeps refresh tokens, which is where the most interesting problem is.

## Concepts

### Authentication and authorization

**Authentication** answers “who are you?”: the user proves it once with a password and gets a token. **Authorization** answers “what may you do?”: on every request, the API checks that the note being touched belongs to the caller. This stage builds both.

### Password hashing

Passwords are never stored. Instead the API stores a **hash**: the output of a one-way function that is easy to compute from the password but practically impossible to reverse. At sign-in, the API hashes the submitted password the same way and compares the results.

The package uses **scrypt**, which is deliberately slow and memory-hungry. A few hundred milliseconds don’t bother a person signing in, but they make guessing millions of passwords expensive for an attacker. Each password also gets a random **salt**, so two users with the same password get different hashes.

### JSON Web Tokens

A **JWT** (pronounced “jot”) is three base64 pieces joined by dots: a header, a payload of **claims**, and a signature. The claims here include `sub` (the user’s ID), `iss` and `aud` (who issued the token and who it is for) and `exp` (when it expires).

The server signs the token with a secret. Anyone can read a JWT’s payload, so never put secrets in it. But nobody can change it without the secret, because the signature would no longer match. Every copy of the API that knows the secret can check a token, which matters in Stage 4.

### Access tokens and refresh tokens

A signed token stays valid until it expires, so the **access token** is short-lived: 15 minutes here. To avoid asking for the password every 15 minutes, sign-in also returns a **refresh token**, a long random string that can be traded for a new pair of tokens.

Refresh tokens **rotate**: each one works exactly once, and trading it in returns a new one. If a used refresh token is ever presented again, two parties must hold it: the real user and possibly a thief. The API can’t tell which is which, so it revokes every token from that sign-in (its **family**) and both must sign in again. Like passwords, refresh tokens are stored only as hashes.

| Token | Format | Lifetime | Sent with | Checked by |
| --- | --- | --- | --- | --- |
| Access token | Signed JWT | 15 minutes | Every API request, in the `Authorization` header | Verifying the signature |
| Refresh token | Random string | 30 days, single use | Only `POST /auth/token/refresh` and `/auth/token/revoke` | Looking up its hash in the database |

### Two requests at the same moment

“Works exactly once” is harder than it sounds. Suppose the code reads the token, sees that it is unused, and then marks it as used. Two requests that arrive together can both read “unused” before either one writes, and both succeed. This is called a **race condition**.

The fix is to check and write in one step, and to let the database decide who was first:

```sql
UPDATE refresh_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL
```

Postgres runs two of these on the same row one after the other. The first changes one row. The second finds that `used_at` is no longer empty and changes none, so that request knows it lost. You used the same idea in Stage 1, when `update()` ran one statement instead of looking first.

### Guards

A Nest **guard** works like an Angular route guard: it runs before a route and decides whether the request may continue. The package registers one for the whole app. It rejects any request without a valid access token, unless the route carries a `@Public()` decorator. It also attaches the signed-in user to the request, so controllers can read it with `@CurrentUser()`.

Closed by default is the safe direction. If you forget a decorator, a public route stops working and you notice. The other way round, a private route would stand open and nobody would notice.

### Security headers and CORS

**Security headers** tell browsers to switch on protections, such as refusing to show your API inside another site’s frame. Nest sends a standard set with one call, `app.useSecurityHeaders()`.

**CORS** controls which websites’ scripts may call your API from a visitor’s browser. You’ll know it from Angular development as the error you get when `localhost:4200` calls an API on another port. This API allows no websites by default, and you list the ones you trust in an environment variable. CORS is enforced by browsers only, so `curl` and Postman are unaffected.

## Steps

Start from your finished, tagged Stage 1. Run npm commands inside `api/` and `docker compose` commands in `notes-aws/`. Stop the API’s container, so that port 3000 is free, but keep the database running:

```bash
docker compose stop api
docker compose up -d --wait db
```

### Step 1: Install the packages and add the settings

```bash
npm install @nestjs/authentication @nestjs/throttler
```

Generate a random secret. Everyone who has it can sign in as anyone, so make a new one for every environment and never reuse this one on AWS.

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Add two lines to `api/.env`, with your own secret. The second lists the websites that may call the API; `localhost:4200` is where an Angular app runs during development.

```
JWT_SECRET=paste-your-secret-here
CORS_ORIGINS=http://localhost:4200
```

Replace `api/src/config.ts`, so the app refuses to start without a proper secret:

```typescript
import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.url(),
  // Signs the access tokens: at least 32 characters.
  JWT_SECRET: z.string().min(32),
  // The websites allowed to call the API from a browser, comma-separated. None by default.
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((origin) => origin.trim()).filter(Boolean))
    .pipe(z.array(z.url())),
});

export type Env = z.infer<typeof envSchema>;
```

### Step 2: Add the tables

Replace `api/src/database/schemas.ts`. Two tables join the first one, and every note gets an owner:

```typescript
import { boolean, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const notes = pgTable(
  'notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    body: text('body').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (table) => [index('notes_owner_id_created_at_idx').on(table.ownerId, table.createdAt)],
);

// What @nestjs/authentication remembers about each refresh token. The id is the token's hash.
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text('id').primaryKey(),
    familyId: text('family_id').notNull(),
    userId: text('user_id').notNull(),
    createdAt: at('created_at').notNull(),
    expiresAt: at('expires_at').notNull(),
    familyExpiresAt: at('family_expires_at').notNull(),
    usedAt: at('used_at'),
    revoked: boolean('revoked').notNull().default(false),
    claims: jsonb('claims').$type<Record<string, unknown>>(),
  },
  (table) => [
    index('refresh_tokens_family_id_idx').on(table.familyId),
    index('refresh_tokens_user_id_idx').on(table.userId),
    index('refresh_tokens_family_expires_at_idx').on(table.familyExpiresAt),
  ],
);

export type Note = typeof notes.$inferSelect;
```

The database now guards three rules by itself:

- `unique()` means no two users can have the same email, even if they sign up at the same moment.
- `references()` is a **foreign key**: a note’s owner must exist. With `cascade`, deleting a user also deletes their notes.
- An **index** keeps the notes sorted by owner and date, so finding one user’s notes stays fast when the table has millions of rows.

Generate the migration and read the new `migration.sql` file:

```bash
npm run db:generate -- --name=users
```

It contains `ADD COLUMN "owner_id" uuid NOT NULL`. Your notes from Stage 1 have no owner, so Postgres would refuse it. They are only practice notes, so delete them, from `notes-aws/`:

```bash
docker compose exec db psql -U notes -d notes -c "TRUNCATE notes"
```

Then run the migration, from `api/`:

```bash
npm run db:migrate
```

With real users you could not throw their notes away. You would use three smaller steps instead: add the column without `NOT NULL`, fill in an owner for every row, and then make it required.

### Step 3: Add the users module

The package never reads your users table. It asks your code for a user, and your code decides what a user looks like. Create `api/src/users/user.ts`:

```typescript
export interface User {
  id: string;
  email: string;
  createdAt: Date;
}
```

Create `api/src/users/users.repository.ts`. This is the only class that ever sees password hashes. Everything else gets a `User`, which has none, so a hash can’t end up in a response or a log by accident.

```typescript
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { users } from '../database/schemas.js';
import type { User } from './user.js';

const columns = { id: users.id, email: users.email, createdAt: users.createdAt };

@Injectable()
export class UsersRepository {
  constructor(@InjectDrizzle() private readonly db: NodePgDatabase) {}

  /** The new user, or `null` when the email is taken. */
  async create(email: string, passwordHash: string): Promise<User | null> {
    // One statement: two sign-ups with the same email can't both succeed.
    const [user] = await this.db
      .insert(users)
      .values({ email: normalize(email), passwordHash })
      .onConflictDoNothing({ target: users.email })
      .returning(columns);
    return user ?? null;
  }

  async findById(id: string): Promise<User | null> {
    const [user] = await this.db.select(columns).from(users).where(eq(users.id, id));
    return user ?? null;
  }

  /** For password sign-in only. */
  async findCredentials(email: string): Promise<{ user: User; passwordHash: string } | null> {
    const [row] = await this.db.select().from(users).where(eq(users.email, normalize(email)));
    if (!row) {
      return null;
    }
    const { passwordHash, ...user } = row;
    return { user, passwordHash };
  }

  async updatePasswordHash(id: string, passwordHash: string): Promise<void> {
    await this.db.update(users).set({ passwordHash }).where(eq(users.id, id));
  }
}

const normalize = (email: string) => email.trim().normalize('NFC').toLowerCase();
```

Create `api/src/users/me.controller.ts`. `GET /me` tells callers who they are signed in as:

```typescript
import { CurrentUser } from '@nestjs/authentication';
import { Controller, Get } from '@nestjs/common';
import type { User } from './user.js';

@Controller('me')
export class MeController {
  @Get()
  me(@CurrentUser() user: User) {
    return user;
  }
}
```

Create `api/src/users/users.module.ts`. It exports the repository, because the sign-in code in the next steps needs it:

```typescript
import { Module } from '@nestjs/common';
import { MeController } from './me.controller.js';
import { UsersRepository } from './users.repository.js';

@Module({
  controllers: [MeController],
  providers: [UsersRepository],
  exports: [UsersRepository],
})
export class UsersModule {}
```

### Step 4: Check passwords

Create `api/src/auth/credentials.service.ts`:

```typescript
import { PasswordHasher } from '@nestjs/authentication';
import { ConflictException, Injectable } from '@nestjs/common';
import type { User } from '../users/user.js';
import { UsersRepository } from '../users/users.repository.js';

@Injectable()
export class CredentialsService {
  constructor(
    private readonly usersRepository: UsersRepository,
    private readonly passwordHasher: PasswordHasher,
  ) {}

  async register(email: string, password: string): Promise<User> {
    const user = await this.usersRepository.create(email, await this.passwordHasher.hash(password));
    if (!user) {
      throw new ConflictException('Email already registered');
    }
    return user;
  }

  /** The user, or `null` when the email or the password is wrong. */
  async verify(email: string, password: string): Promise<User | null> {
    const found = await this.usersRepository.findCredentials(email);
    // With no account, verify() checks a dummy hash, so the response
    // time doesn't reveal which emails are registered.
    const valid = await this.passwordHasher.verify(password, found?.passwordHash);
    if (!valid || !found) {
      return null;
    }
    if (this.passwordHasher.needsRehash(found.passwordHash)) {
      await this.usersRepository.updatePasswordHash(found.user.id, await this.passwordHasher.hash(password));
    }
    return found.user;
  }
}
```

Notice that `verify()` does the slow password check even when the email is unknown. If it returned early, an unknown email would get an answer in a few milliseconds and a known one in a few hundred. Anyone with a stopwatch could find out who has an account.

`needsRehash` is for the future: when computers get faster and you raise the cost of a hash, each user’s hash is upgraded the next time they sign in.

### Step 5: Turn a token into a user

Create `api/src/auth/jwt-auth.provider.ts`. The package checks the token’s signature, issuer, audience and expiry. Your `validate()` then loads the user it belongs to:

```typescript
import { AuthenticationRegistry, JwtBearerProvider, type JwtClaims } from '@nestjs/authentication';
import { Injectable } from '@nestjs/common';
import type { User } from '../users/user.js';
import { UsersRepository } from '../users/users.repository.js';

@Injectable()
export class JwtAuth extends JwtBearerProvider<User> {
  constructor(
    private readonly usersRepository: UsersRepository,
    registry: AuthenticationRegistry,
  ) {
    super({ realm: 'notes' });
    registry.registerProvider(this);
  }

  // Returning null (the user was deleted) rejects the token.
  validate({ sub }: JwtClaims) {
    return sub ? this.usersRepository.findById(sub) : null;
  }
}
```

This runs one small database query on every request. Its advantage is that deleting a user locks them out at once, instead of when their token expires. Stage 5 looks at making it cheaper.

Create `api/src/auth/authentication-types.ts`, which tells the package what your `User` looks like. After this, `@CurrentUser('id')` only accepts the name of a real field.

```typescript
import type { User } from '../users/user.js';

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: User;
  }
}
```

### Step 6: Store the refresh tokens

Without a store of yours, the package keeps refresh tokens in memory, and it refuses to start that way in production. Create `api/src/auth/drizzle-refresh-token.store.ts`, which keeps them in Postgres:

```typescript
import { AuthenticationStorage, type RefreshTokenRecord, type RefreshTokenStore } from '@nestjs/authentication';
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, eq, inArray, isNull, lte, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { refreshTokens } from '../database/schemas.js';

@Injectable()
export class DrizzleRefreshTokenStore implements RefreshTokenStore {
  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    storage: AuthenticationStorage,
  ) {
    storage.registerSource({ refreshTokens: this });
  }

  async getRefreshToken(id: string): Promise<RefreshTokenRecord | undefined> {
    const [row] = await this.db.select().from(refreshTokens).where(eq(refreshTokens.id, id));
    if (!row) {
      return undefined;
    }
    const { revoked: _, usedAt, claims, ...token } = row;
    return { ...token, usedAt: usedAt ?? undefined, claims: claims ?? undefined };
  }

  async saveRefreshToken(record: RefreshTokenRecord): Promise<void> {
    await this.db.insert(refreshTokens).values(record);
    // Clean up families that have reached their absolute end.
    const expired = this.db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(lte(refreshTokens.familyExpiresAt, record.createdAt))
      .orderBy(refreshTokens.id)
      .for('update');
    await this.db.delete(refreshTokens).where(inArray(refreshTokens.id, expired));
  }

  async markRefreshTokenUsed(id: string, at: Date): Promise<boolean> {
    // Check and write in one statement: of two parallel refreshes, only one changes the row.
    const updated = await this.db
      .update(refreshTokens)
      .set({ usedAt: at })
      .where(and(eq(refreshTokens.id, id), isNull(refreshTokens.usedAt)))
      .returning({ id: refreshTokens.id });
    return updated.length === 1;
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.revokeRefreshTokens(eq(refreshTokens.familyId, familyId));
  }

  async isRefreshTokenFamilyRevoked(familyId: string): Promise<boolean> {
    const revoked = await this.db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(and(eq(refreshTokens.familyId, familyId), eq(refreshTokens.revoked, true)))
      .limit(1);
    return revoked.length > 0;
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    await this.revokeRefreshTokens(eq(refreshTokens.userId, userId));
  }

  // Locks the rows in id order first. Two updates that lock the same rows in
  // a different order can wait for each other forever, which is a deadlock.
  private async revokeRefreshTokens(rows: SQL): Promise<void> {
    const locked = this.db.select({ id: refreshTokens.id }).from(refreshTokens).where(rows).orderBy(refreshTokens.id).for('update');
    await this.db.update(refreshTokens).set({ revoked: true }).where(inArray(refreshTokens.id, locked));
  }
}
```

Most of this is ordinary reading and writing. The method to study is `markRefreshTokenUsed()`: it is the single `UPDATE` from the Concepts section. You will test it against real parallel requests in Step 12.

### Step 7: Add the sign-in routes

Create `api/src/auth/auth.schemas.ts`:

```typescript
import { z } from 'zod';

export const signUpSchema = z.object({
  email: z.email(),
  password: z.string().min(12).max(128),
});
export type SignUpDto = z.infer<typeof signUpSchema>;

// No minimum here: a password set under an older rule still signs in.
export const signInSchema = z.object({
  email: z.email(),
  password: z.string().max(128),
});
export type SignInDto = z.infer<typeof signInSchema>;

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1),
});
export type RefreshTokenDto = z.infer<typeof refreshTokenSchema>;
```

Create `api/src/auth/auth.controller.ts`. `@Public()` on the class opens all four routes, since nobody has a token yet when they sign in.

```typescript
import { Public, TokenService } from '@nestjs/authentication';
import { Body, Controller, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import {
  refreshTokenSchema,
  signInSchema,
  signUpSchema,
  type RefreshTokenDto,
  type SignInDto,
  type SignUpDto,
} from './auth.schemas.js';
import { CredentialsService } from './credentials.service.js';

@Public()
@Controller('auth')
export class AuthController {
  constructor(
    private readonly credentialsService: CredentialsService,
    private readonly tokenService: TokenService,
  ) {}

  @Post('sign-up')
  async signUp(@Body({ schema: signUpSchema }) body: SignUpDto) {
    const user = await this.credentialsService.register(body.email, body.password);
    return this.tokenService.issue(user.id, { method: 'password', claims: { amr: ['pwd'] } });
  }

  @Post('token')
  @HttpCode(200)
  async token(@Body({ schema: signInSchema }) body: SignInDto) {
    const user = await this.credentialsService.verify(body.email, body.password);
    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return this.tokenService.issue(user.id, { method: 'password', claims: { amr: ['pwd'] } });
  }

  // An unknown, expired or reused refresh token gets a 401.
  @Post('token/refresh')
  @HttpCode(200)
  refresh(@Body({ schema: refreshTokenSchema }) body: RefreshTokenDto) {
    return this.tokenService.refresh(body.refreshToken);
  }

  // Signs this device out. An unknown token gets the same answer.
  @Post('token/revoke')
  @HttpCode(204)
  async revoke(@Body({ schema: refreshTokenSchema }) body: RefreshTokenDto) {
    await this.tokenService.revoke(body.refreshToken);
  }
}
```

A wrong password and an unknown email get the same message, for the same reason as the timing in Step 4. The `amr` claim records how the user signed in: `pwd` is the standard short name for a password.

Create `api/src/auth/auth.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module.js';
import { AuthController } from './auth.controller.js';
import { CredentialsService } from './credentials.service.js';
import { DrizzleRefreshTokenStore } from './drizzle-refresh-token.store.js';
import { JwtAuth } from './jwt-auth.provider.js';

@Module({
  imports: [UsersModule],
  controllers: [AuthController],
  providers: [JwtAuth, CredentialsService, DrizzleRefreshTokenStore],
})
export class AuthModule {}
```

### Step 8: Limit how fast anyone can guess

Nothing stops a script from trying thousands of passwords. `@nestjs/throttler` counts requests and answers `429 Too Many Requests` when there are too many.

Counting by IP address alone is not enough, because everyone in one office can share an address. So there are two counters: `default` counts per address on every route, and `account` counts per address **and** email wherever the request names an email.

Create `api/src/auth/account-email.ts`, which finds that email:

```typescript
/** The email the request body names, in its normal form, or `''`. */
export function accountEmail(req: { body?: { email?: unknown } }): string {
  const email = req.body?.email;
  return typeof email === 'string' ? email.trim().normalize('NFC').toLowerCase() : '';
}
```

Now replace `api/src/app.module.ts`. It brings everything together:

```typescript
import { AuthenticationModule } from '@nestjs/authentication';
import { Module, StandardSchemaValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_PIPE } from '@nestjs/core';
import { DrizzleModule } from '@nestjs/drizzle';
import { ThrottlerGuard, ThrottlerModule, minutes, normalizeIp } from '@nestjs/throttler';
import { drizzle } from 'drizzle-orm/node-postgres';
import { accountEmail } from './auth/account-email.js';
import { AuthModule } from './auth/auth.module.js';
import { envSchema, type Env } from './config.js';
import { HealthController } from './health.controller.js';
import { NotesModule } from './notes/notes.module.js';
import { UsersModule } from './users/users.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validationSchema: envSchema }),
    DrizzleModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        drizzle,
        connection: config.get('DATABASE_URL', { infer: true }),
      }),
    }),
    AuthenticationModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        accessToken: {
          key: config.get('JWT_SECRET', { infer: true }),
          issuer: 'notes-api',
          audience: 'notes-api',
          ttl: '15m',
        },
        refreshToken: { ttl: '30d', absoluteTtl: '90d' },
      }),
    }),
    ThrottlerModule.forRoot([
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
    ]),
    UsersModule,
    AuthModule,
    NotesModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_PIPE, useClass: StandardSchemaValidationPipe },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
```

An access token lasts 15 minutes. A refresh token lasts 30 days, and `absoluteTtl` ends the whole family after 90 days, however often it was refreshed.

The two sign-in routes need tighter limits than the rest. In `api/src/auth/auth.controller.ts`, add this import:

```typescript
import { SkipThrottle, Throttle, hours, minutes } from '@nestjs/throttler';
```

Put these two decorators directly above `@Post('sign-up')`. Every sign-up names a new email, so the `account` counter is no use there and the address gets a stricter limit instead:

```typescript
  @SkipThrottle({ account: true })
  @Throttle({ default: { limit: 10, ttl: hours(1) } })
```

And this one directly above `@Post('token')`:

```typescript
  @Throttle({ default: { limit: 30, ttl: minutes(15) }, account: { limit: 5, ttl: minutes(15) } })
```

The counters live in the API’s memory. That is fine for one copy, and becomes a problem in Stage 4 when there are two.

Finally, replace `api/src/health.controller.ts`. Docker’s health check has no token, and it should never be refused for asking too often:

```typescript
import { Public } from '@nestjs/authentication';
import { Controller, Get } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';

@Public()
@SkipThrottle()
@Controller('health')
export class HealthController {
  @Get()
  health() {
    return { status: 'ok' };
  }
}
```

### Step 9: Make notes private

Replace `api/src/notes/notes.service.ts`. Every method now takes the owner’s ID first, and every query includes it:

```typescript
import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, desc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { notes, type Note } from '../database/schemas.js';
import type { CreateNoteDto, ListNotesQuery, UpdateNoteDto } from './notes.schemas.js';

@Injectable()
export class NotesService {
  constructor(@InjectDrizzle() private readonly db: NodePgDatabase) {}

  findAll(ownerId: string, { limit, offset }: ListNotesQuery): Promise<Note[]> {
    return this.db
      .select()
      .from(notes)
      .where(eq(notes.ownerId, ownerId))
      .orderBy(desc(notes.createdAt), desc(notes.id))
      .limit(limit)
      .offset(offset);
  }

  async findOne(ownerId: string, id: string): Promise<Note> {
    const [note] = await this.db.select().from(notes).where(this.owned(ownerId, id));
    return note ?? notFound();
  }

  async create(ownerId: string, dto: CreateNoteDto): Promise<Note> {
    const [note] = await this.db
      .insert(notes)
      .values({ ...dto, ownerId })
      .returning();
    return note;
  }

  async update(ownerId: string, id: string, dto: UpdateNoteDto): Promise<Note> {
    // One statement, no read before the write: a concurrent DELETE can't be undone.
    const [note] = await this.db
      .update(notes)
      .set({ ...dto, updatedAt: new Date() })
      .where(this.owned(ownerId, id))
      .returning();
    return note ?? notFound();
  }

  async remove(ownerId: string, id: string): Promise<void> {
    const deleted = await this.db.delete(notes).where(this.owned(ownerId, id)).returning({ id: notes.id });
    if (deleted.length === 0) {
      notFound();
    }
  }

  private owned(ownerId: string, id: string) {
    return and(eq(notes.id, id), eq(notes.ownerId, ownerId));
  }
}

function notFound(): never {
  throw new NotFoundException('Note not found');
}
```

Someone else’s note gets a 404, exactly like a note that doesn’t exist. A 403 would confirm that the ID is real.

In `create()`, `ownerId` comes after `...dto`, and it comes from the token. A client can’t create a note in someone else’s name by sending an `ownerId` of its own.

Replace `api/src/notes/notes.controller.ts`, which passes the signed-in user’s ID along:

```typescript
import { CurrentUser } from '@nestjs/authentication';
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
  createNoteSchema,
  listNotesQuerySchema,
  updateNoteSchema,
  type CreateNoteDto,
  type ListNotesQuery,
  type UpdateNoteDto,
} from './notes.schemas.js';
import { NotesService } from './notes.service.js';

const noteId = { schema: z.uuid() };

@Controller('notes')
export class NotesController {
  constructor(private readonly notesService: NotesService) {}

  @Get()
  findAll(@CurrentUser('id') userId: string, @Query({ schema: listNotesQuerySchema }) query: ListNotesQuery) {
    return this.notesService.findAll(userId, query);
  }

  @Get(':id')
  findOne(@CurrentUser('id') userId: string, @Param('id', noteId) id: string) {
    return this.notesService.findOne(userId, id);
  }

  @Post()
  create(@CurrentUser('id') userId: string, @Body({ schema: createNoteSchema }) dto: CreateNoteDto) {
    return this.notesService.create(userId, dto);
  }

  @Patch(':id')
  update(
    @CurrentUser('id') userId: string,
    @Param('id', noteId) id: string,
    @Body({ schema: updateNoteSchema }) dto: UpdateNoteDto,
  ) {
    return this.notesService.update(userId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser('id') userId: string, @Param('id', noteId) id: string) {
    return this.notesService.remove(userId, id);
  }
}
```

### Step 10: Add security headers and CORS

Replace `api/src/main.ts`:

```typescript
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NodeAdapter, type NestNodeApplication } from '@nestjs/platform-node';
import { AppModule } from './app.module.js';
import type { Env } from './config.js';

const app = await NestFactory.create<NestNodeApplication>(AppModule, new NodeAdapter());
app.useSecurityHeaders();
app.enableShutdownHooks();

const config = app.get<ConfigService<Env, true>>(ConfigService);
app.enableCors({ origin: config.get('CORS_ORIGINS', { infer: true }) });

await app.listen(config.get('PORT', { infer: true }));
```

### Step 11: Try it

```bash
npm run start:dev
```

The log should contain a line saying that the refresh tokens live in `DrizzleRefreshTokenStore`. In a second terminal:

```bash
curl -i http://localhost:3000/notes
curl http://localhost:3000/health
```

The first answers 401, and the second still works. The Checkpoint below tries the rest. Stop the server before you go on.

### Step 12: Write your first tests

You have now checked the same things by hand several times. From here on there are rules that must never break, such as “Bob can’t read Ada’s notes”, so let the computer check them.

```bash
npm install --save-dev @nestjs/testing vitest vite @electric-sql/pglite
npm pkg set scripts.test="vitest run"
```

Create `api/vitest.config.ts`. These settings replace your `.env` file while the tests run:

```typescript
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.spec.ts'],
    env: {
      DATABASE_URL: 'postgres://unused-in-tests',
      TEST_DATABASE_URL: 'postgres://notes:notes@localhost:5432/notes_test',
      JWT_SECRET: 'test-only-jwt-secret-of-at-least-32-bytes',
    },
  },
});
```

Create `api/test/test-app.ts`, a helper that every test file can use. It starts your real app, with two parts swapped for faster ones. The database is **PGlite**, a small Postgres that runs inside the test, with your real migrations applied. And password hashing is made cheap.

```typescript
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { PasswordHasher } from '@nestjs/authentication';
import { getDrizzleToken } from '@nestjs/drizzle';
import { NodeAdapter, type NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { AppModule } from '../src/app.module.js';

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export async function createTestApp() {
  const pglite = new PGlite();
  const db = drizzle({ client: pglite });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) });

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(getDrizzleToken())
    .useValue(db)
    .overrideProvider(PasswordHasher)
    .useValue(new PasswordHasher({ logN: 10 }))
    .compile();
  const app = moduleRef.createNestApplication<NestNodeApplication>(new NodeAdapter());
  await app.init();

  /** Sends one request, as a signed-in user when `user` is given. */
  const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, user?: Tokens) =>
    app.inject({ method, url, payload, headers: user && { authorization: `Bearer ${user.accessToken}` } });

  const signUp = async (email: string) =>
    (await send('POST', '/auth/sign-up', { email, password: 'correct horse battery' })).json<Tokens>();

  async function close() {
    await app.close();
    await pglite.close();
  }

  return { send, signUp, close };
}
```

Create `api/test/api.spec.ts`:

```typescript
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type Tokens } from './test-app.js';

describe('Notes API', () => {
  let api: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    api = await createTestApp();
  });
  afterAll(() => api.close());

  it('rejects requests without a token', async () => {
    expect((await api.send('GET', '/notes')).statusCode).toBe(401);
  });

  it('keeps notes private to their owner', async () => {
    const ada = await api.signUp('ada@example.com');
    const bob = await api.signUp('bob@example.com');
    const created = await api.send('POST', '/notes', { title: 'Ada only', body: 'secret' }, ada);
    expect(created.statusCode).toBe(201);
    const url = `/notes/${created.json<{ id: string }>().id}`;

    expect((await api.send('GET', url, undefined, bob)).statusCode).toBe(404);
    expect((await api.send('PATCH', url, { title: 'x' }, bob)).statusCode).toBe(404);
    expect((await api.send('DELETE', url, undefined, bob)).statusCode).toBe(404);
    expect((await api.send('GET', '/notes', undefined, bob)).json()).toEqual([]);

    expect((await api.send('GET', url, undefined, ada)).json()).toMatchObject({ title: 'Ada only', body: 'secret' });
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const { refreshToken } = await api.signUp('carol@example.com');
    const refresh = (token: string) => api.send('POST', '/auth/token/refresh', { refreshToken: token });

    const first = await refresh(refreshToken);
    expect(first.statusCode).toBe(200);
    const successor = first.json<Tokens>().refreshToken;

    expect((await refresh(refreshToken)).statusCode).toBe(401);
    expect((await refresh(successor)).statusCode).toBe(401);
  });

  it('slows down password guessing', async () => {
    const guess = () => api.send('POST', '/auth/token', { email: 'dave@example.com', password: 'wrong' });
    for (let i = 0; i < 5; i++) {
      expect((await guess()).statusCode).toBe(401);
    }
    expect((await guess()).statusCode).toBe(429);
  });
});
```

PGlite has a single connection, so two requests never truly collide in it. Your refresh token store has to survive exactly that, so test the store on the real Postgres. The package comes with a ready-made set of checks for stores, including parallel ones.

Create `api/test/refresh-token-store.spec.ts`:

```typescript
import { fileURLToPath } from 'node:url';
import { AuthenticationStorage } from '@nestjs/authentication';
import { authenticationStoreContract } from '@nestjs/authentication/testing';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { DrizzleRefreshTokenStore } from '../src/auth/drizzle-refresh-token.store.js';

describe('DrizzleRefreshTokenStore', () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const db = drizzle({ client: pool });

  beforeAll(() => migrate(db, { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) }));
  afterAll(() => pool.end());

  async function emptyStore() {
    await pool.query('TRUNCATE refresh_tokens');
    return { refreshTokens: new DrizzleRefreshTokenStore(db, new AuthenticationStorage()) };
  }

  for (const c of authenticationStoreContract(emptyStore, { contracts: ['refreshTokens'], concurrent: true })) {
    it(c.name, c.run);
  }
});
```

This test empties its table, so it gets a database of its own. Create that once, from `notes-aws/`:

```bash
docker compose exec db psql -U notes -d notes -c "CREATE DATABASE notes_test"
```

Then run everything from `api/`:

```bash
npm test
```

### Step 13: Pass the settings to the container

The API’s container needs the secret too. In `docker-compose.yml`, add an `env_file` to the `api` service, just above its `environment`:

```yaml
    env_file:
      - ./api/.env
```

Compose now reads your `.env` file, and `environment` wins where both set the same thing. So the container gets `JWT_SECRET` and `CORS_ORIGINS` from the file, and keeps its own `DATABASE_URL` with `db` as the host. The secret stays out of both git and the image.

### Step 14: Run it and save your work

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 2: multiple users with JWT authentication"
git tag stage-2
git push origin main
git push origin stage-2
```

Check that `git status` never lists `.env` before you commit.

## Checkpoint

With the API running, work through these in a second terminal (Git Bash or WSL on Windows, or the same requests in Postman). Where a command says to paste something, copy it from the previous response.

```bash
# 1. Health is public; notes are not
curl http://localhost:3000/health
curl -i http://localhost:3000/notes

# 2. Sign up Ada (copy accessToken and refreshToken from the response)
curl -X POST http://localhost:3000/auth/sign-up \
  -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}'
ADA_TOKEN=paste-ada-access-token
ADA_REFRESH=paste-ada-refresh-token

# 3. Who am I, and create a private note (copy its id)
curl http://localhost:3000/me -H "Authorization: Bearer $ADA_TOKEN"
curl -X POST http://localhost:3000/notes \
  -H "Authorization: Bearer $ADA_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"Ada note","body":"only for Ada"}'
NOTE_ID=paste-note-id

# 4. Sign up Bob and try to read Ada's note
curl -X POST http://localhost:3000/auth/sign-up \
  -H "Content-Type: application/json" \
  -d '{"email":"bob@example.com","password":"another long password"}'
BOB_TOKEN=paste-bob-access-token
curl http://localhost:3000/notes/$NOTE_ID -H "Authorization: Bearer $BOB_TOKEN"
curl http://localhost:3000/notes -H "Authorization: Bearer $BOB_TOKEN"

# 5. The same email again, and a short password
curl -X POST http://localhost:3000/auth/sign-up -H "Content-Type: application/json" \
  -d '{"email":"ADA@example.com","password":"correct horse battery"}'
curl -X POST http://localhost:3000/auth/sign-up -H "Content-Type: application/json" \
  -d '{"email":"eve@example.com","password":"short"}'

# 6. Wrong password and unknown email
curl -X POST http://localhost:3000/auth/token -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"wrong password"}'
curl -X POST http://localhost:3000/auth/token -H "Content-Type: application/json" \
  -d '{"email":"nobody@example.com","password":"wrong password"}'

# 7. Rotate the refresh token, then reuse the old one
curl -X POST http://localhost:3000/auth/token/refresh -H "Content-Type: application/json" \
  -d "{\"refreshToken\":\"$ADA_REFRESH\"}"
NEW_REFRESH=paste-the-new-refresh-token
curl -X POST http://localhost:3000/auth/token/refresh -H "Content-Type: application/json" \
  -d "{\"refreshToken\":\"$ADA_REFRESH\"}"
curl -X POST http://localhost:3000/auth/token/refresh -H "Content-Type: application/json" \
  -d "{\"refreshToken\":\"$NEW_REFRESH\"}"

# 8. Security headers and CORS
curl -i http://localhost:3000/health
curl -i -X OPTIONS http://localhost:3000/notes -H "Origin: http://localhost:4200" \
  -H "Access-Control-Request-Method: POST" -H "Access-Control-Request-Headers: authorization,content-type"
curl -i -X OPTIONS http://localhost:3000/notes -H "Origin: https://evil.example" \
  -H "Access-Control-Request-Method: POST"

# 9. Restart the API: Ada is still signed in
docker compose restart api
curl --retry 10 --retry-all-errors --retry-delay 1 http://localhost:3000/me -H "Authorization: Bearer $ADA_TOKEN"
```

You are done with Stage 2 when every item below is true:

- [ ] `/health` returns `{"status":"ok"}`, and `/notes` without a token returns `401` with `missing_credentials`
- [ ] Sign-up returns an `accessToken`, a `refreshToken` and `"expiresIn":900`
- [ ] `/me` returns Ada’s id and email, with no password hash anywhere in the response
- [ ] Bob gets `404` for Ada’s note and an empty list `[]` for his own notes
- [ ] Signing up again as `ADA@example.com` returns `409`, and a password under 12 characters returns `400`
- [ ] The wrong password and the unknown email both return the same `401 Invalid email or password`
- [ ] The first refresh returns new tokens; reusing the old refresh token returns `Refresh token reused`; after that, even the new refresh token returns `Refresh token invalid`
- [ ] `/health` responses include `Content-Security-Policy`, `Strict-Transport-Security` and `X-Frame-Options` headers
- [ ] The `localhost:4200` preflight gets `Access-Control-Allow-Origin: http://localhost:4200`; the `evil.example` one gets no such header
- [ ] After the restart, Ada’s access token still works
- [ ] `npm test` passes
- [ ] Your work is committed, tagged `stage-2`, and `.env` is not in the commit

## Break it on purpose

1. **Read a token.** Paste the middle part of an access token into `atob("...")` in a browser console. You can read `sub`, `iss`, `aud` and `exp` without any secret, which is why tokens must never carry anything private.
2. **Tamper with a token.** An access token has three parts separated by dots. Change one character in the middle of the last part and call `/me`. You get `401` with `invalid signature`. Changing the other parts fails too, sometimes with `malformed token` when the result is no longer readable.
3. **Guess a password.** Send a wrong password for `ada@example.com` six times. The sixth gets `429 Too Many Requests`, and so does the correct password. Bob can still sign in. This also has a downside: someone can lock Ada out for 15 minutes, though only from their own IP address.
4. **Forget the owner check.** In `notes.service.ts`, make `owned()` return only `eq(notes.id, id)`, then run `npm test`. The test for private notes fails, because Bob can now read Ada’s note. This kind of bug is called broken object-level authorization, and it is one of the most common security flaws in APIs. Undo the change.
5. **Create a race.** Replace the body of `markRefreshTokenUsed()` with a version that looks first and writes second:

   ```typescript
    const token = await this.getRefreshToken(id);
    if (!token || token.usedAt) return false;
    await this.db.update(refreshTokens).set({ usedAt: at }).where(eq(refreshTokens.id, id));
    return true;
   ```

   It looks reasonable, and `api.spec.ts` still passes. But `refresh-token-store.spec.ts` fails: several parallel requests all used the same token. Undo the change.
6. **Delete a user.** Sign up someone new, keep their token, then run `docker compose exec db psql -U notes -d notes -c "DELETE FROM users WHERE email = 'their@email'"`. Their token has not expired, but `/me` now returns 401, and their notes are gone too because of the `cascade` rule.
7. **Change the secret.** Put a different `JWT_SECRET` in `api/.env` and run `docker compose up -d`. Every access token stops working at once, because all of them were signed with the old secret. That is the first thing to do if the secret leaks. Refresh tokens still work, because they are random strings in the database and not signed, so people get a new access token without typing their password.
8. **Remove a `@Public()`.** Take it off the health controller and rebuild. After about 30 seconds, `docker compose ps` shows the API as `unhealthy`, because Docker’s health check has no token. Put it back.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `Config validation error: JWT_SECRET` at startup | `.env` has no secret, or it is under 32 characters. In Docker, `env_file` may be missing | Recheck Step 1 and Step 13 |
| The migration fails with `column "owner_id" ... contains null values` | The `notes` table still has notes from Stage 1 | Run the `TRUNCATE` command from Step 2, then migrate again. If it failed inside Docker, run `docker compose up` again afterwards |
| Every request returns 401 with `missing_credentials` | The header is missing or misspelled | Send `Authorization: Bearer <token>` with one space and the word `Bearer` |
| 401 on a token that just worked | It is over 15 minutes old, or the secret changed | Use the refresh token, or sign in again |
| `429 Too Many Requests` while you are testing | You reached a limit: ten sign-ups an hour, or five sign-ins per email in 15 minutes | Restart the API. The counters are in memory, so they start again from zero |
| `/health` returns 401, or the container is `unhealthy` | `@Public()` is missing on the health controller | Add it back (Step 8) |
| `Nest can't resolve dependencies of the JwtAuth` or `CredentialsService` | `UsersModule` doesn’t export `UsersRepository`, or `AuthModule` doesn’t import `UsersModule` | Recheck Steps 3 and 7 |
| The store test fails with `database "notes_test" does not exist` or `ECONNREFUSED` | The test database was never created, or Postgres is not running | Run `docker compose up -d --wait db`, then the `CREATE DATABASE` command from Step 12. `docker compose down -v` deletes the test database too |
| The browser shows a CORS error from an Angular app | Its origin isn’t in `CORS_ORIGINS` | Add the exact origin, including scheme and port, such as `http://localhost:4200`, with no `/` at the end |
| `.env` shows up in `git status` | `.gitignore` is missing the `.env` line | Add it before committing; if you already pushed a secret, generate a new one |

When this stage works, move on to [Stage 3](stage-3-object-storage.md).

---

[Back to the overview](README.md)
