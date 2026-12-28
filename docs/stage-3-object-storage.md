# Stage 3: Object storage with MinIO

## Goal

By the end of this stage, users and notes survive restarts, because they live in S3-compatible object storage instead of the API’s memory. The API itself holds no user or note data any more, which is what lets Stage 4 run two copies of it. Expect this stage to take three to four hours.

Refresh tokens still live in memory until Stage 5, so after a restart people keep their accounts and notes, but have to log in again once their access token expires.

### Read alongside

The “Store notes in PostgreSQL” section of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) takes a different path: a database instead of object storage. This guide uses object storage so you learn the S3 API you will use on AWS. Compare how each handles “find all notes of one user”: a database answers with one query, while here you design the answer into the file names. The tutorial’s rule that only one class ever sees password hashes applies here too.

## Concepts

### Object storage

**Object storage** keeps whole files, called **objects**, in containers called **buckets**. Each object has a **key**, which is its full name, such as `notes/42/7.json`. You can put, get, list and delete objects over HTTP, and that is nearly all. You can’t change part of an object: you replace it.

Keys look like folder paths, but there are no folders. `notes/42/` is just a **prefix** that many keys share, and listing by prefix is the only kind of search you get.

**Amazon S3** is AWS’s object storage, and its API became a standard that many products copy. **MinIO** is one of them. It runs in a container on your laptop, and code written for it works on S3 by changing the settings.

### Keys are your database design

With no queries, you choose keys so that every question the app asks is either “get this exact key” or “list this prefix”:

| Question | Key | Operation |
| --- | --- | --- |
| Log in with an email | `users/<email>.json` | Get |
| Who is user 42? | `user-ids/<userId>.json`, which holds the email | Get, then get the user |
| All notes of one user | `notes/<userId>/` | List the prefix, then get each |
| One note of one user | `notes/<userId>/<noteId>.json` | Get |

The owner’s ID is part of the note’s key, so the API can’t even express “fetch this note without knowing whose it is”. Bob asking for Ada’s note looks under `notes/<bob>/`, where it doesn’t exist, and gets a 404.

### Two people claim the same name at once

Checking whether an email is free and then saving the user leaves a gap between the two steps. Two sign-ups arriving together could both see “free”, and the second would overwrite the first. This is a **race condition**. In Stage 2 it couldn’t happen, because the check and the save ran in one go in one process.

S3 closes the gap with a **conditional write**: `If-None-Match: *` means “save this only if the key doesn’t exist yet”. The storage server decides, so exactly one of the two sign-ups wins, no matter how many API copies are running.

### Volumes

Containers are disposable, so MinIO’s files can’t live inside its container either. A **volume** is storage that Docker manages outside any container. `docker compose down` removes containers but keeps volumes; `docker compose down -v` deletes the volumes too.

### Access keys today, an IAM role later

MinIO needs to know who is calling, so the API sends an **access key** and a **secret key**, kept in `.env`. On AWS you will leave those two settings out. The AWS SDK then looks for credentials in other places, and finds the temporary ones that AWS gives a server through its **IAM role**. No key is ever stored on the server, and the code doesn’t change.

## Steps

All paths are relative to `notes-aws/`. Start from your finished, tagged Stage 2.

### Step 1: Add the settings

Add these lines to `.env`:

```
S3_ENDPOINT=http://localhost:9000
S3_REGION=us-east-1
S3_BUCKET=notes
S3_ACCESS_KEY=notes-local
S3_SECRET_KEY=notes-local-secret
```

These keys only work on the MinIO container on your laptop, so simple values are fine. Replace `.env.example` to match:

```
# Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
JWT_SECRET=
# Comma-separated browser origins allowed to call the API
CORS_ORIGINS=http://localhost:4200

# Object storage. On AWS, leave out S3_ENDPOINT and both keys.
S3_ENDPOINT=http://localhost:9000
S3_REGION=us-east-1
S3_BUCKET=notes
S3_ACCESS_KEY=notes-local
S3_SECRET_KEY=notes-local-secret
```

### Step 2: Run MinIO in Docker Compose

Replace `docker-compose.yml`:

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
      - S3_ENDPOINT=http://minio:9000
    depends_on:
      minio:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
      interval: 10s
      timeout: 3s
      retries: 3
    restart: unless-stopped

  minio:
    image: cgr.dev/chainguard/minio:latest
    command: server /data --console-address :9001
    ports:
      - "127.0.0.1:9000:9000"
      - "127.0.0.1:9001:9001"
    environment:
      - MINIO_ROOT_USER=${S3_ACCESS_KEY}
      - MINIO_ROOT_PASSWORD=${S3_SECRET_KEY}
    volumes:
      - minio-data:/data
    healthcheck:
      test: ["CMD", "mc", "ready", "local"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped

volumes:
  minio-data:
```

What is new here:

- **The image.** MinIO’s makers stopped publishing free images, so this uses the one that Chainguard, a security company, builds from the same source and keeps patched.
- **Two ports.** 9000 is the S3 API and 9001 is a web console for browsing files. The `127.0.0.1:` in front means only your own laptop can reach them, not others on your network.
- **`S3_ENDPOINT=http://minio:9000`.** Inside the Compose network, each service is reachable by its name. `localhost` inside the api container means the api container itself. A value under `environment` wins over the same one from `env_file`, so `.env` can keep the `localhost` address for `npm run start:dev`.
- **`depends_on` with `service_healthy`.** The API starts only after MinIO answers its health check.
- **`${S3_ACCESS_KEY}`.** Compose fills this in from `.env`, so both sides always use the same keys.

Start MinIO on its own and check that it works:

```bash
docker compose up -d minio
docker compose ps
```

Open http://localhost:9001 and sign in with `notes-local` and `notes-local-secret`. There are no buckets yet; the API creates one in the next step.

### Step 3: Add the storage service

Install the AWS SDK’s S3 client:

```bash
cd api
npm install @aws-sdk/client-s3
```

Replace `api/src/config.ts`. `storageConfig()` includes the endpoint and keys only when they are set, which is what makes the switch to AWS a settings change.

```typescript
import type { S3ClientConfig } from '@aws-sdk/client-s3';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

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

export const storageBucket = () => required('S3_BUCKET');

export function storageConfig(): S3ClientConfig {
  const config: S3ClientConfig = { region: required('S3_REGION') };
  // Only MinIO needs an address: without one, the SDK calls Amazon S3.
  if (process.env.S3_ENDPOINT) {
    config.endpoint = process.env.S3_ENDPOINT;
    config.forcePathStyle = true;
  }
  // Without keys here, the SDK finds its own: on EC2, those of the IAM role.
  if (process.env.S3_ACCESS_KEY) {
    config.credentials = {
      accessKeyId: process.env.S3_ACCESS_KEY,
      secretAccessKey: required('S3_SECRET_KEY'),
    };
  }
  return config;
}
```

`forcePathStyle` puts the bucket in the path (`http://minio:9000/notes/...`). S3 normally puts it in the host name (`https://notes.s3.amazonaws.com/...`), which would need extra DNS setup on your laptop.

Create `api/src/storage/storage.service.ts`. It is the only class that knows about S3. The rest of the app saves and loads plain objects by key.

```typescript
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  NoSuchKey,
  NotFound,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  paginateListObjectsV2,
} from '@aws-sdk/client-s3';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { storageBucket, storageConfig } from '../config.js';

/** Saves and loads JSON objects by key. The only class that talks to S3. */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly bucket = storageBucket();
  private readonly s3 = new S3Client(storageConfig());

  /** Creates the bucket on first start. On AWS it exists already, so this only checks it. */
  async onModuleInit() {
    try {
      await this.check();
    } catch (error) {
      if (!(error instanceof NotFound)) {
        throw error;
      }
      await this.createBucket();
    }
  }

  /** Throws when the bucket can't be reached. */
  async check(): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }

  /** The stored object, or null when the key doesn't exist. */
  async get<T>(key: string): Promise<T | null> {
    try {
      const { Body } = await this.s3.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return JSON.parse(await Body!.transformToString()) as T;
    } catch (error) {
      if (error instanceof NoSuchKey) {
        return null;
      }
      throw error;
    }
  }

  async put(key: string, value: unknown): Promise<void> {
    await this.s3.send(new PutObjectCommand(this.jsonObject(key, value)));
  }

  /** Saves only if the key is free. False when something is already stored there. */
  async putIfAbsent(key: string, value: unknown): Promise<boolean> {
    try {
      await this.s3.send(
        new PutObjectCommand({ ...this.jsonObject(key, value), IfNoneMatch: '*' }),
      );
      return true;
    } catch (error) {
      if (isConflict(error)) {
        return false;
      }
      throw error;
    }
  }

  /** Succeeds even when the key doesn't exist. */
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Every key that starts with the prefix. S3 returns at most 1,000 per page. */
  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const pages = paginateListObjectsV2(
      { client: this.s3 },
      { Bucket: this.bucket, Prefix: prefix },
    );
    for await (const page of pages) {
      keys.push(...(page.Contents ?? []).map((object) => object.Key!));
    }
    return keys;
  }

  private jsonObject(key: string, value: unknown) {
    return {
      Bucket: this.bucket,
      Key: key,
      Body: JSON.stringify(value),
      ContentType: 'application/json',
    };
  }

  private async createBucket() {
    try {
      await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }));
      this.logger.log(`Created bucket ${this.bucket}`);
    } catch (error) {
      // Another copy of the API created it a moment ago.
      if (!(error instanceof Error) || error.name !== 'BucketAlreadyOwnedByYou') {
        throw error;
      }
    }
  }
}

/** 412: the condition failed. 409: another write to the same key was in progress. */
const isConflict = (error: unknown) =>
  error instanceof S3ServiceException &&
  [409, 412].includes(error.$metadata.httpStatusCode ?? 0);
```

Create `api/src/storage/storage.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { StorageService } from './storage.service.js';

@Module({
  providers: [StorageService],
  exports: [StorageService],
})
export class StorageModule {}
```

### Step 4: Store users

Replace `api/src/users/users.service.ts`. Every method now returns a promise, because storage is a network call away.

```typescript
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { StorageService } from '../storage/storage.service.js';
import type { StoredUser, User } from './user.model.js';

/** The only class that ever sees password hashes. Everything it returns is a plain User. */
@Injectable()
export class UsersService {
  constructor(private readonly storage: StorageService) {}

  /** The new user, or null when the email is already registered. */
  async create(email: string, passwordHash: string): Promise<User | null> {
    const user: StoredUser = {
      id: randomUUID(),
      email: normalize(email),
      passwordHash,
      createdAt: new Date().toISOString(),
    };
    // The ID entry goes first. If the API stops between the two writes, an unused
    // entry is harmless, but a user who can't be found by ID could never sign in.
    await this.storage.put(idKey(user.id), { email: user.email });
    if (!(await this.storage.putIfAbsent(userKey(user.email), user))) {
      await this.storage.delete(idKey(user.id));
      return null;
    }
    return toUser(user);
  }

  async findById(id: string): Promise<User | null> {
    const entry = await this.storage.get<{ email: string }>(idKey(id));
    const user = entry && (await this.findStored(entry.email));
    return user && user.id === id ? toUser(user) : null;
  }

  /** For login only: the user plus their stored hash. */
  async findCredentials(email: string): Promise<{ user: User; passwordHash: string } | null> {
    const stored = await this.findStored(normalize(email));
    return stored ? { user: toUser(stored), passwordHash: stored.passwordHash } : null;
  }

  private findStored(email: string): Promise<StoredUser | null> {
    return this.storage.get<StoredUser>(userKey(email));
  }
}

const normalize = (email: string) => email.trim().toLowerCase();

// Encoded, because an email may contain characters like "/" that mean something in a key.
const userKey = (email: string) => `users/${encodeURIComponent(email)}.json`;
const idKey = (id: string) => `user-ids/${id}.json`;

const toUser = ({ passwordHash: _hash, ...user }: StoredUser): User => user;
```

Replace `api/src/users/users.module.ts` to import the storage module:

```typescript
import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module.js';
import { MeController } from './me.controller.js';
import { UsersService } from './users.service.js';

@Module({
  imports: [StorageModule],
  controllers: [MeController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
```

### Step 5: Wait for the users service

The auth code calls three methods that now return promises, so each call needs an `await`. Replace `api/src/auth/auth.service.ts`:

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
    const user = await this.usersService.create(email, await this.passwordService.hash(password));
    if (!user) {
      throw new ConflictException('Email already registered');
    }
    return this.tokenService.issue(user);
  }

  async login(email: string, password: string): Promise<TokenPair> {
    const found = await this.usersService.findCredentials(email);
    // Always verify, even with no account, so response times look the same.
    const valid = await this.passwordService.verify(password, found?.passwordHash);
    if (!valid || !found) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return this.tokenService.issue(found.user);
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    const record = await this.tokenService.spend(refreshToken);
    const user = await this.usersService.findById(record.userId);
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

In `api/src/auth/auth.guard.ts`, change one line near the end:

```typescript
    const user = await this.usersService.findById(payload.sub);
```

Don’t skip that one. Without `await`, `user` is a promise, a promise is never empty, and the “User no longer exists” check would never fail. TypeScript catches it here, because a promise isn’t a `User`.

### Step 6: Store notes

Replace `api/src/notes/notes.service.ts`:

```typescript
import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { StorageService } from '../storage/storage.service.js';
import { CreateNoteDto } from './dto/create-note.dto.js';
import type { Note } from './note.model.js';

@Injectable()
export class NotesService {
  constructor(private readonly storage: StorageService) {}

  /** The owner's notes, oldest first. */
  async findAll(ownerId: string): Promise<Note[]> {
    const keys = await this.storage.list(`notes/${ownerId}/`);
    const notes = await Promise.all(keys.map((key) => this.storage.get<Note>(key)));
    return notes
      .filter((note) => note !== null) // deleted between the list and the get
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
    return note;
  }

  async remove(ownerId: string, id: string): Promise<void> {
    await this.findOne(ownerId, id); // S3 deletes silently, so check for the 404 first
    await this.storage.delete(noteKey(ownerId, id));
  }
}

const noteKey = (ownerId: string, id: string) => `notes/${ownerId}/${id}.json`;
```

Replace `api/src/notes/notes.module.ts`, so it imports the storage module:

```typescript
import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module.js';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';

@Module({
  imports: [StorageModule],
  controllers: [NotesController],
  providers: [NotesService],
})
export class NotesModule {}
```

The notes controller needs one change. `remove` must wait for the service, or the API would answer `204` before knowing whether the delete worked. In `api/src/notes/notes.controller.ts`, change the last method:

```typescript
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.notesService.remove(userId, id);
  }
```

The other methods return the service’s promise, and Nest waits for it by itself.

### Step 7: Run it and save your work

With the MinIO container running, `npm run start:dev` in `api/` works as before. Then run everything in Docker from the repo root:

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 3: users and notes in object storage"
git tag stage-3
git push origin main
git push origin stage-3
```

## Checkpoint

Run these in Git Bash or WSL on Windows. From here on, a small `field` helper copies values out of the JSON responses, so you don’t have to paste them by hand.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }

# 1. Sign up Ada, or log in if she exists already
curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}'
ADA=$(curl -s -X POST $API/auth/login -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}' | field accessToken)

# 2. Create a note
NOTE_ID=$(curl -s -X POST $API/notes -H "Authorization: Bearer $ADA" -H "$JSON" \
  -d '{"title":"Still here","content":"after a restart"}' | field id)

# 3. Throw the API container away and start a new one
docker compose rm --stop --force api
docker compose up -d --wait

# 4. The same token and the same note still work
curl -s $API/me -H "Authorization: Bearer $ADA"
curl -s $API/notes/$NOTE_ID -H "Authorization: Bearer $ADA"

# 5. Sign up twenty times at once with the same new email
for i in $(seq 20); do
  curl -s -o /dev/null -w "%{http_code}\n" -X POST $API/auth/sign-up -H "$JSON" \
    -d '{"email":"race@example.com","password":"another long password"}' &
done | sort | uniq -c

# 6. Look at the stored files
docker compose exec minio sh -c \
  'mc alias set me http://localhost:9000 $MINIO_ROOT_USER $MINIO_ROOT_PASSWORD >/dev/null && mc ls --recursive me/notes'

# 7. Delete the note twice
curl -s -o /dev/null -w "%{http_code}\n" -X DELETE $API/notes/$NOTE_ID -H "Authorization: Bearer $ADA"
curl -s -o /dev/null -w "%{http_code}\n" -X DELETE $API/notes/$NOTE_ID -H "Authorization: Bearer $ADA"
```

You are done with Stage 3 when every item below is true:

- [ ] After the container was replaced, `/me` and the note still work with the old token
- [ ] The twenty sign-ups print one `201` and nineteen `409`
- [ ] The file list shows keys under `notes/`, `user-ids/` and `users/`
- [ ] The first delete returns `204` and the second returns `404`
- [ ] `docker compose down` followed by `docker compose up -d` keeps the data
- [ ] Your work is committed, tagged `stage-3`, and `.env` is not in the commit

## Break it on purpose

1. **Read a user file.** In the console at http://localhost:9001, open the `notes` bucket and download Ada’s file under `users/`. You see the password hash, but not the password. Whoever can read this bucket can start guessing passwords, which is why Stage 8 keeps it private.
2. **Stop the storage.** Run `docker compose stop minio`, then list your notes. After a few retries you get a `500`, while `/health` still says `ok`. The API is alive but can’t do its job, and Stage 4 adds a check that can tell the difference. Start it again with `docker compose start minio`.
3. **Use the wrong key.** Change `S3_SECRET_KEY` for the API only, by adding `- S3_SECRET_KEY=wrong` under its `environment`, then run `docker compose up -d`. The API keeps restarting, and `docker compose logs api` shows a `403` error. Remove the line again.
4. **Bring the race back.** In `create()` in `users.service.ts`, replace the `putIfAbsent` check with a `findStored` check, then a pause (`await new Promise((r) => setTimeout(r, 500));`), then a plain `put`. Rebuild, and repeat the twenty sign-ups with a new email. Several return `201`, and all but one of those people have lost their account. The pause only makes the gap easy to hit: without it the bug is still there, just rare enough to miss in testing. Revert the change.
5. **Delete the volume.** Run `docker compose down -v` and start again. Everything is gone, because `-v` deletes volumes. Remember which flag does that.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `S3_BUCKET must be set` at startup | The new settings are missing from `.env` | Recheck Step 1 |
| `ECONNREFUSED 127.0.0.1:9000` from the api container | The container uses `localhost` as the storage address | Set `S3_ENDPOINT=http://minio:9000` under `environment` in `docker-compose.yml` |
| `ECONNREFUSED` when running `npm run start:dev` | MinIO isn’t running | Run `docker compose up -d minio` |
| `getaddrinfo ENOTFOUND notes.minio` | `forcePathStyle` is missing | Recheck `storageConfig()` in Step 3 |
| `SignatureDoesNotMatch` or `InvalidAccessKeyId` | The API and MinIO have different keys | Keep both in `.env`, then run `docker compose up -d` so both containers pick them up |
| `minio` never becomes healthy | Port 9000 or 9001 is in use, or the secret key is under 8 characters | Run `docker compose logs minio` |
| `401 User no longer exists` with an old token | The token belongs to a Stage 2 user, who only existed in memory | Sign up again |

When this stage works, move on to [Stage 4](stage-4-load-balancing.md).

---

[Back to the overview](README.md)
