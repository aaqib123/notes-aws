# Stage 2: Multiple users

## Goal

By the end of this stage, users sign up and log in with an email and password, every note belongs to the user who created it, and nobody can read or delete anyone else’s notes. Every route requires a valid token unless it is explicitly marked public. Expect this stage to take three to five hours.

Users and tokens still live in memory, so a restart signs everyone out. Stage 3 stores users in MinIO, and Stage 5 moves refresh tokens to Redis.

### Read alongside

The “Sign users in with JWTs” and “Set security headers and CORS” sections of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) build the same features with the `@nestjs/authentication` package, which does the security-sensitive work for you. This lesson builds each piece by hand on Stage 1’s Express setup, using `@nestjs/jwt`, so you can see how hashing, token signing and refresh-token rotation work. Once it works, read the tutorial’s version: you will recognise every part, and it is the better choice for a real product.

## Concepts

### Authentication and authorization

**Authentication** answers “who are you?”: the user proves it once with a password and gets a token. **Authorization** answers “what may you do?”: on every request, the API checks that the note being touched belongs to the caller. This stage builds both.

### Password hashing

Passwords are never stored. Instead the API stores a **hash**: the output of a one-way function that is easy to compute from the password but practically impossible to reverse. At login, the API hashes the submitted password the same way and compares the results.

This lesson uses **scrypt**, which is built into Node’s `crypto` module. scrypt is deliberately slow and memory-hungry, which makes guessing millions of passwords expensive for an attacker. Each password also gets a random **salt**, so two users with the same password get different hashes.

### JSON Web Tokens

A **JWT** (pronounced “jot”) is three base64 pieces joined by dots: a header, a payload of **claims**, and a signature. The payload here holds `sub` (the user’s ID), `email`, `iss` and `aud` (who issued the token and who it is for) and `exp` (when it expires).

The server signs the token with a secret. Anyone can read a JWT’s payload, so never put secrets in it, but nobody can change it without the secret, because the signature would no longer match. That lets any copy of the API trust a token without looking anything up, which matters in Stage 4.

### Access tokens and refresh tokens

A JWT can’t be cancelled once issued, so the **access token** is kept short-lived: 15 minutes here. To avoid making users log in every 15 minutes, login also returns a **refresh token**, a long random string valid for 30 days that can be traded for a new pair of tokens.

Refresh tokens **rotate**: each one works exactly once, and trading it in returns a new one. If a used refresh token is ever presented again, two parties must hold it, the real user and possibly a thief. The API can’t tell which is which, so it revokes every token from that login (its **family**) and both must log in again. Like passwords, refresh tokens are stored only as hashes.

| Token | Format | Lifetime | Sent with | Checked by |
| --- | --- | --- | --- | --- |
| Access token | Signed JWT | 15 minutes | Every API request, in the `Authorization` header | Verifying the signature, with no lookup |
| Refresh token | Random string | 30 days, single use | Only `POST /auth/refresh` and `/auth/logout` | Looking up its hash in the token store |

### Guards

A Nest **guard** works like an Angular route guard: it runs before a route and decides whether the request may continue. This stage registers one guard for the whole app. It rejects any request without a valid access token, unless the route carries a `@Public()` decorator, and it attaches the signed-in user to the request so controllers can read it with `@CurrentUser()`.

### Security headers and CORS

**Security headers** tell browsers to switch on protections, such as refusing to show your API inside another site’s frame. Nest 12 sends a standard set with one call, `app.useSecurityHeaders()`.

**CORS** controls which websites’ scripts may call your API from a visitor’s browser. You’ll know it from Angular development as the error you get when `localhost:4200` calls an API on another port. This API allows no websites by default, and you list the ones you trust, such as your future Angular app, in an environment variable. CORS is enforced by browsers only, so `curl` and Postman are unaffected.

## Steps

All paths are relative to `notes-aws/`. Start from your finished, tagged Stage 1.

### Step 1: Install the JWT library

```bash
cd api
npm install @nestjs/jwt
```

### Step 2: Create a signing secret and read the configuration

The JWT secret signs every access token, so anyone who has it can pretend to be any user. It lives in a `.env` file that is never committed (your `.gitignore` already excludes it).

Generate a random secret:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Create `.env` in the repo root, pasting your secret:

```
JWT_SECRET=paste-your-generated-secret-here
CORS_ORIGINS=http://localhost:4200
```

Create `.env.example` next to it. This one is committed, so anyone cloning the repo knows which settings to provide:

```
# Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
JWT_SECRET=
# Comma-separated browser origins allowed to call the API
CORS_ORIGINS=http://localhost:4200
```

In `api/package.json`, change the `start:dev` script so local runs load that file:

```json
"start:dev": "nest start --watch --env-file ../.env",
```

Create `api/src/config.ts`. Reading settings through functions that check them means the API refuses to start with a missing or weak secret, instead of failing later on the first login.

```typescript
export function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET must be set and at least 32 characters long');
  }
  return secret;
}

export function corsOrigins(): string[] {
  return (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}
```

### Step 3: Add the auth decorators

Two small decorators make the rest of the code read cleanly. Create `api/src/auth/decorators/public.decorator.ts`. It attaches a flag that the guard in Step 9 looks for.

```typescript
import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

/** Marks a route or controller as reachable without a token. */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
```

Create `api/src/auth/decorators/current-user.decorator.ts`. It reads the user that the guard attached to the request.

```typescript
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { User } from '../../users/user.model.js';

/** Injects the signed-in user, or one of its fields: @CurrentUser('id'). */
export const CurrentUser = createParamDecorator(
  (field: keyof User | undefined, context: ExecutionContext) => {
    const user: User = context.switchToHttp().getRequest().user;
    return field ? user[field] : user;
  },
);
```

### Step 4: Add the users module

Create `api/src/users/user.model.ts`. `User` is what the rest of the app sees; `StoredUser` adds the password hash and never leaves the users service.

```typescript
export interface User {
  id: string;
  email: string;
  createdAt: string;
}

export interface StoredUser extends User {
  passwordHash: string;
}
```

Create `api/src/users/users.service.ts`. Emails are stored lowercase, so `Ada@Example.com` and `ada@example.com` are the same account.

```typescript
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { StoredUser, User } from './user.model.js';

/** The only class that ever sees password hashes. Everything it returns is a plain User. */
@Injectable()
export class UsersService {
  private readonly users = new Map<string, StoredUser>();

  /** The new user, or null when the email is already registered. */
  create(email: string, passwordHash: string): User | null {
    const normalized = normalize(email);
    if (this.findStored(normalized)) {
      return null;
    }
    const user: StoredUser = {
      id: randomUUID(),
      email: normalized,
      passwordHash,
      createdAt: new Date().toISOString(),
    };
    this.users.set(user.id, user);
    return toUser(user);
  }

  findById(id: string): User | null {
    const user = this.users.get(id);
    return user ? toUser(user) : null;
  }

  /** For login only: the user plus their stored hash. */
  findCredentials(email: string): { user: User; passwordHash: string } | null {
    const stored = this.findStored(normalize(email));
    return stored ? { user: toUser(stored), passwordHash: stored.passwordHash } : null;
  }

  private findStored(email: string): StoredUser | undefined {
    return [...this.users.values()].find((u) => u.email === email);
  }
}

const normalize = (email: string) => email.trim().toLowerCase();

const toUser = ({ passwordHash: _hash, ...user }: StoredUser): User => user;
```

Create `api/src/users/me.controller.ts`, which returns the signed-in user:

```typescript
import { Controller, Get } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { User } from './user.model.js';

@Controller('me')
export class MeController {
  @Get()
  me(@CurrentUser() user: User) {
    return user;
  }
}
```

Create `api/src/users/users.module.ts`. It exports `UsersService` so the auth module can use it.

```typescript
import { Module } from '@nestjs/common';
import { MeController } from './me.controller.js';
import { UsersService } from './users.service.js';

@Module({
  controllers: [MeController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
```

### Step 5: Hash passwords with scrypt

Create `api/src/auth/password.service.ts`. The stored hash is `salt:key`, both in base64. `timingSafeEqual` compares the two keys in constant time, so response times don’t leak how close a guess was.

```typescript
import { Injectable } from '@nestjs/common';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keyLength: number,
) => Promise<Buffer>;

const KEY_LENGTH = 64;

@Injectable()
export class PasswordService {
  // Checked when an email has no account, so a login for an unknown email
  // takes as long as a wrong password and doesn't reveal who has an account.
  private readonly dummyHash = this.hash(randomBytes(16).toString('hex'));

  /** Returns "salt:key", both base64. */
  async hash(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await scryptAsync(password, salt, KEY_LENGTH);
    return `${salt.toString('base64')}:${key.toString('base64')}`;
  }

  async verify(password: string, storedHash: string | undefined): Promise<boolean> {
    const [salt, key] = (storedHash ?? (await this.dummyHash)).split(':');
    const candidate = await scryptAsync(password, Buffer.from(salt, 'base64'), KEY_LENGTH);
    const matches = timingSafeEqual(candidate, Buffer.from(key, 'base64'));
    return storedHash !== undefined && matches;
  }
}
```

### Step 6: Create the refresh token store

Create `api/src/auth/refresh-token.store.ts`. The abstract class is the contract the rest of the code depends on; the in-memory class is today’s implementation. In Stage 5 you will write a Redis version and swap it in with a one-line change.

```typescript
import { Injectable } from '@nestjs/common';

export interface RefreshTokenRecord {
  id: string; // SHA-256 of the token: the token itself is never stored
  familyId: string; // every token from one login shares a family
  userId: string;
  expiresAt: number;
  usedAt: number | null;
}

/**
 * Where refresh tokens live. Stage 5 swaps the in-memory version for Redis
 * without changing any code that uses this class.
 */
export abstract class RefreshTokenStore {
  abstract save(record: RefreshTokenRecord): Promise<void>;
  abstract find(id: string): Promise<RefreshTokenRecord | undefined>;
  /** True only for the first caller: a second use of the same token gets false. */
  abstract markUsed(id: string): Promise<boolean>;
  abstract revokeFamily(familyId: string): Promise<void>;
  abstract isFamilyRevoked(familyId: string): Promise<boolean>;
}

@Injectable()
export class InMemoryRefreshTokenStore extends RefreshTokenStore {
  private readonly tokens = new Map<string, RefreshTokenRecord>();
  private readonly revokedFamilies = new Set<string>();

  async save(record: RefreshTokenRecord) {
    this.tokens.set(record.id, record);
  }

  async find(id: string) {
    return this.tokens.get(id);
  }

  async markUsed(id: string) {
    const record = this.tokens.get(id);
    if (!record || record.usedAt !== null) {
      return false;
    }
    record.usedAt = Date.now();
    return true;
  }

  async revokeFamily(familyId: string) {
    this.revokedFamilies.add(familyId);
  }

  async isFamilyRevoked(familyId: string) {
    return this.revokedFamilies.has(familyId);
  }
}
```

### Step 7: Issue and rotate tokens

Create `api/src/auth/token.service.ts`. `issue()` signs an access token and creates a refresh token; `spend()` accepts a refresh token exactly once, and revokes the whole family if it comes back a second time.

```typescript
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { User } from '../users/user.model.js';
import { RefreshTokenStore, type RefreshTokenRecord } from './refresh-token.store.js';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

@Injectable()
export class TokenService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly refreshTokens: RefreshTokenStore,
  ) {}

  /** A new access token, plus a refresh token in the given family (a new family by default). */
  async issue(user: User, familyId: string = randomUUID()): Promise<TokenPair> {
    const accessToken = await this.jwtService.signAsync({ sub: user.id, email: user.email });
    const refreshToken = randomBytes(32).toString('base64url');
    await this.refreshTokens.save({
      id: sha256(refreshToken),
      familyId,
      userId: user.id,
      expiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
      usedAt: null,
    });
    return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
  }

  /** Spends a refresh token. Reusing a spent one revokes its whole family. */
  async spend(refreshToken: string): Promise<RefreshTokenRecord> {
    const id = sha256(refreshToken);
    const record = await this.refreshTokens.find(id);
    if (
      !record ||
      record.expiresAt < Date.now() ||
      (await this.refreshTokens.isFamilyRevoked(record.familyId))
    ) {
      throw new UnauthorizedException('Refresh token invalid');
    }
    if (!(await this.refreshTokens.markUsed(id))) {
      // Two parties hold this token: the real client and possibly a thief.
      await this.refreshTokens.revokeFamily(record.familyId);
      throw new UnauthorizedException('Refresh token reused');
    }
    return record;
  }

  /** Signs out the device that holds this token. Unknown tokens are ignored. */
  async revoke(refreshToken: string): Promise<void> {
    const record = await this.refreshTokens.find(sha256(refreshToken));
    if (record) {
      await this.refreshTokens.revokeFamily(record.familyId);
    }
  }
}
```

### Step 8: Add sign-up, login, refresh and logout

Create `api/src/auth/dto/auth.dto.ts`. Sign-up requires at least 12 characters; login has no minimum, so a password set under an older rule still works.

```typescript
import { IsEmail, IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class SignUpDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(12)
  @MaxLength(128)
  password!: string;
}

export class LoginDto {
  @IsEmail()
  email!: string;

  // No minimum: a password set under an older rule can still log in.
  @IsString()
  @MaxLength(128)
  password!: string;
}

export class RefreshTokenDto {
  @IsString()
  @IsNotEmpty()
  refreshToken!: string;
}
```

Create `api/src/auth/auth.service.ts`. Notice that `login()` always runs the password check, even when the email doesn’t exist, and that a wrong email and a wrong password get exactly the same error.

```typescript
import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { UsersService } from '../users/users.service.js';
import { PasswordService } from './password.service.js';
import { TokenService, type TokenPair } from './token.service.js';

@Injectable()
export class AuthService {
  constructor(
    private readonly usersService: UsersService,
    private readonly passwordService: PasswordService,
    private readonly tokenService: TokenService,
  ) {}

  async signUp(email: string, password: string): Promise<TokenPair> {
    const user = this.usersService.create(email, await this.passwordService.hash(password));
    if (!user) {
      throw new ConflictException('Email already registered');
    }
    return this.tokenService.issue(user);
  }

  async login(email: string, password: string): Promise<TokenPair> {
    const found = this.usersService.findCredentials(email);
    // Always verify, even with no account, so response times look the same.
    const valid = await this.passwordService.verify(password, found?.passwordHash);
    if (!valid || !found) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return this.tokenService.issue(found.user);
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    const record = await this.tokenService.spend(refreshToken);
    const user = this.usersService.findById(record.userId);
    if (!user) {
      throw new UnauthorizedException('Refresh token invalid');
    }
    return this.tokenService.issue(user, record.familyId);
  }

  logout(refreshToken: string): Promise<void> {
    return this.tokenService.revoke(refreshToken);
  }
}
```

Create `api/src/auth/auth.controller.ts`. `@Public()` on the class opens all four routes to callers without a token. POST routes answer `201 Created` by default, so login and refresh set `200`, since they don’t create anything.

```typescript
import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { AuthService } from './auth.service.js';
import { Public } from './decorators/public.decorator.js';
import { LoginDto, RefreshTokenDto, SignUpDto } from './dto/auth.dto.js';

@Public()
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('sign-up')
  signUp(@Body() dto: SignUpDto) {
    return this.authService.signUp(dto.email, dto.password);
  }

  @Post('login')
  @HttpCode(200)
  login(@Body() dto: LoginDto) {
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

### Step 9: Protect every route with a guard

Create `api/src/auth/auth.guard.ts`. It skips routes marked `@Public()`, verifies the token’s signature, expiry, issuer and audience, then loads the user and attaches it to the request.

```typescript
import {
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import type { User } from '../users/user.model.js';
import { UsersService } from '../users/users.service.js';
import { IS_PUBLIC_KEY } from './decorators/public.decorator.js';

/** Runs before every route: no valid access token, no entry, unless the route is @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwtService: JwtService,
    private readonly usersService: UsersService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request & { user?: User }>();
    const [type, token] = request.headers.authorization?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) {
      throw new UnauthorizedException('Missing bearer token');
    }

    let payload: { sub: string };
    try {
      payload = await this.jwtService.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const user = this.usersService.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('User no longer exists');
    }
    request.user = user;
    return true;
  }
}
```

Create `api/src/auth/auth.module.ts`. The `APP_GUARD` provider registers the guard for every route in the app, not just this module. Providing `RefreshTokenStore` with `useClass` is the one line Stage 5 changes.

```typescript
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { jwtSecret } from '../config.js';
import { UsersModule } from '../users/users.module.js';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { PasswordService } from './password.service.js';
import { InMemoryRefreshTokenStore, RefreshTokenStore } from './refresh-token.store.js';
import { TokenService } from './token.service.js';

@Module({
  imports: [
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
    { provide: RefreshTokenStore, useClass: InMemoryRefreshTokenStore },
    // Registers AuthGuard for every route in the app, not just this module.
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AuthModule {}
```

### Step 10: Wire up the app module and keep health public

Replace `api/src/app.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AuthModule } from './auth/auth.module.js';
import { NotesModule } from './notes/notes.module.js';
import { UsersModule } from './users/users.module.js';

@Module({
  imports: [UsersModule, AuthModule, NotesModule],
  controllers: [AppController],
})
export class AppModule {}
```

The guard now protects every route, including `/health`, which Docker’s health check calls without a token. Mark it public in `api/src/app.controller.ts`:

```typescript
import { Controller, Get } from '@nestjs/common';
import { Public } from './auth/decorators/public.decorator.js';

@Controller()
export class AppController {
  @Public()
  @Get('health')
  health() {
    return { status: 'ok' };
  }
}
```

### Step 11: Make notes private

Add an owner to `api/src/notes/note.model.ts`:

```typescript
export interface Note {
  id: string;
  ownerId: string;
  title: string;
  content: string;
  createdAt: string;
}
```

Replace `api/src/notes/notes.service.ts`. Every method now takes the owner’s ID and only ever matches notes with that owner. Someone else’s note gets the same 404 as a note that doesn’t exist, so the API never confirms which IDs are in use.

```typescript
import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CreateNoteDto } from './dto/create-note.dto.js';
import type { Note } from './note.model.js';

@Injectable()
export class NotesService {
  private readonly notes: Note[] = [];

  findAll(ownerId: string): Note[] {
    return this.notes.filter((n) => n.ownerId === ownerId);
  }

  findOne(ownerId: string, id: string): Note {
    const note = this.notes.find((n) => n.id === id && n.ownerId === ownerId);
    if (!note) {
      // Someone else's note gets the same answer as a note that doesn't exist.
      throw new NotFoundException(`Note ${id} not found`);
    }
    return note;
  }

  create(ownerId: string, dto: CreateNoteDto): Note {
    const note: Note = {
      id: randomUUID(),
      ownerId,
      title: dto.title,
      content: dto.content,
      createdAt: new Date().toISOString(),
    };
    this.notes.push(note);
    return note;
  }

  remove(ownerId: string, id: string): void {
    const index = this.notes.findIndex((n) => n.id === id && n.ownerId === ownerId);
    if (index === -1) {
      throw new NotFoundException(`Note ${id} not found`);
    }
    this.notes.splice(index, 1);
  }
}
```

Replace `api/src/notes/notes.controller.ts`. `@CurrentUser('id')` passes the signed-in user’s ID to every method.

```typescript
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { CreateNoteDto } from './dto/create-note.dto.js';
import { NotesService } from './notes.service.js';

@Controller('notes')
export class NotesController {
  constructor(private readonly notesService: NotesService) {}

  @Get()
  findAll(@CurrentUser('id') userId: string) {
    return this.notesService.findAll(userId);
  }

  @Get(':id')
  findOne(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.notesService.findOne(userId, id);
  }

  @Post()
  create(@CurrentUser('id') userId: string, @Body() dto: CreateNoteDto) {
    return this.notesService.create(userId, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    this.notesService.remove(userId, id);
  }
}
```

### Step 12: Add security headers and CORS

Replace `api/src/main.ts`. `useSecurityHeaders()` goes first so its headers are on every response, errors included.

```typescript
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { corsOrigins } from './config.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useSecurityHeaders();
  app.enableCors({ origin: corsOrigins() });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
  );
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
```

### Step 13: Pass the settings to the container

In `docker-compose.yml`, add an `env_file` line to the api service so the container gets the same settings from `.env`:

```yaml
services:
  api:
    build: ./api
    ports:
      - "3000:3000"
    env_file:
      - .env
    environment:
      - PORT=3000
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
      interval: 10s
      timeout: 3s
      retries: 3
    restart: unless-stopped
```

### Step 14: Run it and save your work

Try it locally first with `npm run start:dev` in `api/`, then in Docker from the repo root:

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

Check that `git status` never lists `.env` before you commit. If it does, your `.gitignore` is missing the `.env` line.

## Checkpoint

With the API running, work through these in a second terminal (Git Bash or WSL on Windows, or the same requests in Postman). Where a command says to paste a token, copy it from the previous response.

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
  -d '{"title":"Ada note","content":"only for Ada"}'
NOTE_ID=paste-note-id

# 4. Sign up Bob and try to read Ada's note
curl -X POST http://localhost:3000/auth/sign-up \
  -H "Content-Type: application/json" \
  -d '{"email":"bob@example.com","password":"another long password"}'
BOB_TOKEN=paste-bob-access-token
curl http://localhost:3000/notes/$NOTE_ID -H "Authorization: Bearer $BOB_TOKEN"
curl http://localhost:3000/notes -H "Authorization: Bearer $BOB_TOKEN"

# 5. Wrong password and unknown email
curl -X POST http://localhost:3000/auth/login -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"wrong password"}'
curl -X POST http://localhost:3000/auth/login -H "Content-Type: application/json" \
  -d '{"email":"nobody@example.com","password":"wrong password"}'

# 6. Rotate the refresh token, then reuse the old one
curl -X POST http://localhost:3000/auth/refresh -H "Content-Type: application/json" \
  -d "{\"refreshToken\":\"$ADA_REFRESH\"}"
NEW_REFRESH=paste-the-new-refresh-token
curl -X POST http://localhost:3000/auth/refresh -H "Content-Type: application/json" \
  -d "{\"refreshToken\":\"$ADA_REFRESH\"}"
curl -X POST http://localhost:3000/auth/refresh -H "Content-Type: application/json" \
  -d "{\"refreshToken\":\"$NEW_REFRESH\"}"

# 7. Security headers and CORS
curl -i http://localhost:3000/health
curl -i -X OPTIONS http://localhost:3000/notes -H "Origin: http://localhost:4200" \
  -H "Access-Control-Request-Method: POST" -H "Access-Control-Request-Headers: authorization,content-type"
curl -i -X OPTIONS http://localhost:3000/notes -H "Origin: https://evil.example" \
  -H "Access-Control-Request-Method: POST"
```

You are done with Stage 2 when every item below is true:

- [ ] `/health` returns `{"status":"ok"}`, and `/notes` without a token returns `401` with `Missing bearer token`
- [ ] Sign-up returns an `accessToken`, a `refreshToken` and `"expiresIn":900`
- [ ] Signing up again as `ADA@example.com` returns `409 Conflict`, and a password under 12 characters returns `400`
- [ ] `/me` returns Ada's id and email, with no password hash anywhere in the response
- [ ] Bob gets `404` for Ada's note and an empty list `[]` for his own notes
- [ ] The wrong password and the unknown email both return the same `401 Invalid email or password`
- [ ] The first refresh returns new tokens; reusing the old refresh token returns `Refresh token reused`; after that, even the new refresh token returns `Refresh token invalid`
- [ ] `/health` responses include `Content-Security-Policy`, `Strict-Transport-Security` and `X-Frame-Options` headers
- [ ] The `localhost:4200` preflight gets `Access-Control-Allow-Origin: http://localhost:4200`; the `evil.example` one gets no such header
- [ ] The API refuses to start if you remove `JWT_SECRET` from `.env`
- [ ] Your work is committed, tagged `stage-2`, and `.env` is not in the commit

## Break it on purpose

1. **Read a token.** Paste an access token into [jwt.io](https://jwt.io) (or decode its middle part with `atob` in a browser console). You can read `sub`, `email`, `iss`, `aud` and `exp` without any secret, which is why tokens must never carry anything private.
2. **Tamper with a token.** Change one character near the end of an access token and call `/me`. You get `Invalid or expired token`, because the signature no longer matches.
3. **Change the secret.** Sign in, then put a different `JWT_SECRET` in `.env` and restart. The old token now fails, because every token was signed with the old secret. This is also how you would sign everyone out after a leak.
4. **Restart the API.** Sign in, then restart the container and call `/me` with the same token. The signature is still valid, but you get `User no longer exists`, because users lived in memory. Stage 3 fixes this by storing users in MinIO.
5. **Remove a `@Public()`.** Take `@Public()` off the health endpoint and rebuild. Within 30 seconds `docker compose ps` shows the container as `unhealthy`, because Docker’s health check has no token. Put it back.
6. **Forget the owner check.** Temporarily change `findOne` in `notes.service.ts` to match on `id` alone, and Bob can read Ada’s note. This bug class, called broken object-level authorization, is the most common API security flaw. Revert the change.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `JWT_SECRET must be set and at least 32 characters long` at startup | `.env` is missing, not loaded, or the secret is too short | Check `.env` is in the repo root, that `start:dev` has `--env-file ../.env`, and that Compose has `env_file` |
| Every request returns `401 Missing bearer token` | The header is missing or misspelled | Send `Authorization: Bearer <token>` with one space and the word `Bearer` |
| `Invalid or expired token` on a token that just worked | It is over 15 minutes old, or the secret changed | Call `/auth/refresh`, or log in again |
| `/health` returns `401`, or the container is `unhealthy` | `@Public()` is missing on the health route | Add it back (Step 10) |
| `Nest can't resolve dependencies of the AuthGuard` | `UsersModule` doesn’t export `UsersService`, or `AuthModule` doesn’t import it | Recheck Steps 4 and 9 |
| `@CurrentUser()` returns `undefined` | The route is `@Public()`, so the guard never attached a user | Only use `@CurrentUser()` on protected routes |
| The browser shows a CORS error from an Angular app | Its origin isn’t in `CORS_ORIGINS` | Add the exact origin, including scheme and port, such as `http://localhost:4200` |
| `.env` shows up in `git status` | `.gitignore` is missing the `.env` line | Add it before committing; if you already pushed a secret, generate a new one |

When this stage works, move on to [Stage 3](stage-3-object-storage.md).

---

[Back to the overview](README.md)
