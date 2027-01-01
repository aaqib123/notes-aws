# Stage 3: File attachments in S3 storage

## Goal

By the end of this stage, users can attach files to their notes. The files live in S3-compatible object storage, Postgres keeps the details about them, and uploads and downloads go straight between the client and the storage without passing through your API. Expect this stage to take three to four hours.

This is the S3 stage. **MiniStack**, a free program that imitates AWS, plays the part of Amazon S3 on your laptop, and in Stage 8 you switch to the real one by changing settings, not code.

### Read alongside

The NestJS tutorial you followed so far doesn’t cover files. Read the first half of AWS’s page on [presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html), the idea at the heart of this stage. NestJS also has a [file upload tutorial](https://docs.nestjs.com/tutorials/file-uploads) and a storage package of its own. This lesson uses AWS’s SDK directly, so that you see the S3 calls themselves.

## Concepts

### Object storage

**Object storage** keeps whole files, called **objects**, in containers called **buckets**. Each object has a **key**, which is its full name, such as `notes/42/7`. You can put, get, list and delete objects over HTTP, and that is nearly all. You can’t change part of an object: you replace it.

Keys look like folder paths, but there are no folders. `notes/42/` is just a **prefix** that many keys share, and listing by prefix is the only kind of search you get.

**Amazon S3** is AWS’s object storage, and its API became a standard that many products copy. MiniStack answers the same requests on your laptop, so code written against it works on S3 too. It also imitates other AWS services, such as IAM, which decides who may do what.

### What goes where

You could store files in a Postgres column. Small apps sometimes do, but files are large, they rarely change, and nobody searches inside them. They would fill your database’s disk, slow down its backups, and keep its few connections busy while people download.

| Question | Postgres | Object storage |
| --- | --- | --- |
| Which files belong to this note? Who may see them? | Yes, with one query | Only by listing a prefix |
| Change several things together, or not at all | Yes, in a transaction | No, one object at a time |
| Hold a 10 MB file cheaply, and serve it to many people | Poorly | Yes, this is its whole job |

So each does what it is good at. Postgres holds one row per attachment: its name, type, size and note. The bucket holds the bytes.

### Presigned URLs

The obvious way to upload is to send the file to the API, which passes it on to storage. Every byte then travels twice, and your API servers spend their time and memory moving files.

A **presigned URL** avoids that. The API checks that the user may do this, then signs a link with its own storage key. The link allows one action on one object, for a few minutes. The client then talks to the storage directly:

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant S as MiniStack / S3
    C->>A: 1. I want to attach photo.jpg, 2 MB
    A->>C: 2. Allowed. Here is an upload link
    C->>S: 3. PUT the file to the link
    C->>A: 4. Done
    A->>S: 5. Is it really there?
    A->>C: 6. Attached
```

The signature covers the address, the key, the file’s size and type, and the expiry time. Change any of them and the storage refuses. Signing is only arithmetic with the secret key, so step 2 doesn’t contact the storage at all.

A presigned URL works for **anyone who has it**, like a hotel key card. That is why these links expire after five minutes.

### Two systems, one change

A database transaction can’t include the bucket. Something can always fail between the two, so you choose which leftovers you can live with:

- **Uploading:** the row is written first, marked as not uploaded yet. If the client gives up, a harmless unfinished row remains, and the API never shows it.
- **Deleting:** the row goes first, then the file. If the second step fails, an unused file remains and costs a fraction of a cent. The other order could leave a row that points to a missing file, and a user would see a broken download.

The rule: **leave behind something useless, never something broken.**

### Browsers need permission from the bucket

An Angular app at `localhost:4200` that uploads to a link is calling another address, so the browser first asks the storage whether that is allowed. The answer comes from the bucket’s **CORS rule**, which is separate from `CORS_ORIGINS` in your API. Without a rule, S3 refuses every browser, although `curl` still works. MiniStack does the same, so you set the rule now rather than finding out on AWS.

### Access keys today, an IAM role later

The storage needs to know who is calling, so the API has an **access key** and a **secret key** in `.env`. They belong to a user of its own, `notes-api`, which may only use files under `notes/` in one bucket. If the API ever needs a permission that it doesn’t have, you find out on your laptop. On AWS you will leave those two settings out. The AWS SDK then looks for credentials in other places, and finds the temporary ones that AWS gives a server through its **IAM role**. No key is ever stored on the server.

## Steps

Start from your finished, tagged Stage 2. As before, run npm commands inside `api/` and `docker compose` commands in `notes-aws/`.

### Step 1: Run MiniStack

Create `infra/local/api-policy.json`. It lists what the API may do, and Stage 8 uses the same two rules for the real bucket:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListFiles",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::notes-files"
    },
    {
      "Sid": "ReadAndWriteFiles",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::notes-files/notes/*"
    }
  ]
}
```

Create `infra/local/cors.json`. It lists the websites that may upload and download from a browser:

```json
{
  "CORSRules": [
    {
      "AllowedOrigins": ["http://localhost:4200"],
      "AllowedMethods": ["GET", "PUT"],
      "AllowedHeaders": ["content-type"]
    }
  ]
}
```

Replace `docker-compose.yml`. Two services are new, and `api` gets two more settings:

```yaml
services:
  db:
    image: postgres:17-alpine
    environment:
      - POSTGRES_USER=notes
      - POSTGRES_PASSWORD=notes
      - POSTGRES_DB=notes
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - db-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "notes", "-d", "notes"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped

  ministack:
    image: ministackorg/ministack:1.6.6
    environment:
      - AUTH=true
      - AWS_ACCESS_KEY_ID=local-admin
      - AWS_SECRET_ACCESS_KEY=local-admin-secret
      - S3_PERSIST=1
      - S3_DATA_DIR=/data/s3
      - PERSIST_STATE=1
      - STATE_DIR=/data/state
    ports:
      - "127.0.0.1:4566:4566"
    volumes:
      - ministack-data:/data
    restart: unless-stopped

  setup-storage:
    image: ministackorg/ministack:1.6.6
    entrypoint: ["sh", "-ec"]
    command:
      - |
        aws s3api head-bucket --bucket notes-files 2>/dev/null || aws s3api create-bucket --bucket notes-files
        aws s3api put-bucket-cors --bucket notes-files --cors-configuration file:///setup/cors.json
        aws iam get-user --user-name notes-api >/dev/null 2>&1 || aws iam create-user --user-name notes-api
        aws iam put-user-policy --user-name notes-api --policy-name notes-api --policy-document file:///setup/api-policy.json
    environment:
      - AWS_ENDPOINT_URL=http://ministack:4566
      - AWS_DEFAULT_REGION=us-east-1
      - AWS_ACCESS_KEY_ID=local-admin
      - AWS_SECRET_ACCESS_KEY=local-admin-secret
    volumes:
      - ./infra/local:/setup:ro
    depends_on:
      ministack:
        condition: service_healthy

  migrate:
    build:
      context: ./api
      target: build
    command: npm run db:migrate
    environment:
      - DATABASE_URL=postgres://notes:notes@db:5432/notes
    depends_on:
      db:
        condition: service_healthy

  api:
    build: ./api
    ports:
      - "3000:3000"
    env_file:
      - ./api/.env
    environment:
      - PORT=3000
      - DATABASE_URL=postgres://notes:notes@db:5432/notes
      - S3_ENDPOINT=http://ministack:4566
      - S3_PUBLIC_ENDPOINT=http://localhost:4566
    depends_on:
      migrate:
        condition: service_completed_successfully
      setup-storage:
        condition: service_completed_successfully
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 10s
      timeout: 3s
      retries: 3
    restart: unless-stopped

volumes:
  db-data:
  ministack-data:
```

- **`AUTH=true` matters most.** Without it, MiniStack accepts uploads with a wrong signature, or with none, so a mistake in your code would only show up on AWS.
- **`local-admin`** is MiniStack’s own administrator, like the root user of an AWS account. Only `setup-storage` uses it. The API never does.
- **`S3_PERSIST` and `PERSIST_STATE`** keep the files, and the users and keys, in the volume. By default, MiniStack forgets everything when its container is removed.
- **The version is fixed.** MiniStack is young and changes often, so upgrade when you choose to, and run the Checkpoint again afterwards.
- **`setup-storage` runs once and exits**, like `migrate`. It creates the bucket, its CORS rule and the API’s user with ordinary AWS commands, and is safe to run again. Setting up a place to run is not something the API should do, or be allowed to do.
- **Two addresses for one storage.** The API’s container reaches MiniStack at `ministack:4566`. Your browser or `curl` runs outside Docker and needs `localhost:4566`. The address is part of what gets signed, so the API has to know both. On AWS, both are the same and neither setting is needed.

Stop the old API and start the new services:

```bash
docker compose stop api
docker compose up -d db ministack setup-storage
docker compose logs setup-storage
```

The log shows a new bucket and a new user, and no errors. Now create an access key for that user:

```bash
docker compose exec ministack awslocal iam create-access-key --user-name notes-api
```

Keep the `AccessKeyId` and `SecretAccessKey` from the answer for the next step. As on AWS, the secret is shown only once. `awslocal` is the normal `aws` command, pointed at MiniStack. It runs inside the container, so it never touches a real AWS account.

### Step 2: Add the settings and the S3 client

```bash
npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
```

Add these lines to `api/.env`. Use the two values you just got for the keys.

```
S3_ENDPOINT=http://localhost:4566
S3_BUCKET=notes-files
S3_ACCESS_KEY=paste-your-access-key-id-here
S3_SECRET_KEY=paste-your-secret-access-key-here
```

Replace `api/src/config.ts`:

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
  S3_BUCKET: z.string().min(1),
  S3_REGION: z.string().default('us-east-1'),
  // Only for MiniStack. Without them, the SDK calls Amazon S3 and finds its own credentials.
  S3_ENDPOINT: z.url().optional(),
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;
```

### Step 3: Write the storage service

Create `api/src/storage/storage.service.ts`. It is the only class that knows about S3:

```typescript
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
  paginateListObjectsV2,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config.js';

const LINK_SECONDS = 5 * 60;

@Injectable()
export class StorageService {
  private readonly bucket: string;
  private readonly s3: S3Client;
  // The same storage, at the address that clients outside Docker can reach.
  private readonly publicS3: S3Client;

  constructor(private readonly config: ConfigService<Env, true>) {
    this.bucket = config.get('S3_BUCKET', { infer: true });
    const endpoint = config.get('S3_ENDPOINT', { infer: true });
    this.s3 = this.createClient(endpoint);
    this.publicS3 = this.createClient(config.get('S3_PUBLIC_ENDPOINT', { infer: true }) ?? endpoint);
  }

  /** A link that accepts one file, of exactly this type and size. */
  uploadUrl(key: string, contentType: string, size: number): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
    });
    return getSignedUrl(this.publicS3, command, {
      expiresIn: LINK_SECONDS,
      signableHeaders: new Set(['content-type']),
    });
  }

  /** A link that downloads the file under this name. */
  downloadUrl(key: string, filename: string): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    });
    return getSignedUrl(this.publicS3, command, { expiresIn: LINK_SECONDS });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (error instanceof NotFound) {
        return false;
      }
      throw error;
    }
  }

  /** Succeeds even when there is no such object. */
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Deletes every object whose key starts with the prefix. */
  async deleteAll(prefix: string): Promise<void> {
    // S3 lists at most 1,000 keys at a time, which is also the most it deletes at a time.
    const pages = paginateListObjectsV2({ client: this.s3 }, { Bucket: this.bucket, Prefix: prefix });
    for await (const { Contents } of pages) {
      if (Contents?.length) {
        const Objects = Contents.map(({ Key }) => ({ Key }));
        await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects } }));
      }
    }
  }

  private createClient(endpoint?: string): S3Client {
    const accessKeyId = this.config.get('S3_ACCESS_KEY', { infer: true });
    const secretAccessKey = this.config.get('S3_SECRET_KEY', { infer: true });
    return new S3Client({
      region: this.config.get('S3_REGION', { infer: true }),
      endpoint,
      forcePathStyle: endpoint !== undefined,
      credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
      // The client sends the file, so the API can't put its checksum in the link.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      // Give up quickly when storage doesn't answer.
      maxAttempts: 2,
      requestHandler: { connectionTimeout: 1000, requestTimeout: 5000 },
    });
  }
}
```

- `attachment` in `downloadUrl` tells the browser to save the file, not to open it. Users can upload anything, and an uploaded web page should not run in someone else’s browser.
- `forcePathStyle` puts the bucket in the path (`http://localhost:4566/notes-files/...`). S3 normally puts it in the host name, which would need extra DNS setup on your laptop.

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

### Step 4: Add the attachments table

In `api/src/database/schemas.ts`, add `integer` to the import from `drizzle-orm/pg-core`. Then add this table below `notes`:

```typescript
export const attachments = pgTable(
  'attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    noteId: uuid('note_id')
      .notNull()
      .references(() => notes.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    // Empty until the file has arrived in storage.
    uploadedAt: at('uploaded_at'),
  },
  (table) => [index('attachments_note_id_idx').on(table.noteId)],
);

export type Attachment = typeof attachments.$inferSelect;
```

There is no column for the object’s key. It is always `notes/<note id>/<attachment id>`, so storing it would only create a second truth that can go wrong. The user’s filename is not part of the key either: two files may share a name, and a filename can contain anything.

```bash
npm run db:generate -- --name=attachments
npm run db:migrate
```

### Step 5: Write the attachment routes

Create `api/src/attachments/attachments.schemas.ts`:

```typescript
import { z } from 'zod';

const TEN_MEGABYTES = 10 * 1024 * 1024;

export const createAttachmentSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  contentType: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/, 'must look like image/png'),
  size: z.number().int().min(1).max(TEN_MEGABYTES),
});
export type CreateAttachmentDto = z.infer<typeof createAttachmentSchema>;
```

Create `api/src/attachments/attachments.service.ts`:

```typescript
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { attachments, type Attachment } from '../database/schemas.js';
import { NotesService } from '../notes/notes.service.js';
import { StorageService } from '../storage/storage.service.js';
import type { CreateAttachmentDto } from './attachments.schemas.js';

@Injectable()
export class AttachmentsService {
  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    private readonly notes: NotesService,
    private readonly storage: StorageService,
  ) {}

  /** Only finished uploads, oldest first. */
  async findAll(userId: string, noteId: string): Promise<Attachment[]> {
    await this.notes.findOne(userId, noteId);
    return this.db
      .select()
      .from(attachments)
      .where(and(eq(attachments.noteId, noteId), isNotNull(attachments.uploadedAt)))
      .orderBy(asc(attachments.createdAt), asc(attachments.id));
  }

  /** Writes the row first, then hands out a link for the file. */
  async create(userId: string, noteId: string, dto: CreateAttachmentDto) {
    await this.notes.findOne(userId, noteId);
    const [attachment] = await this.db
      .insert(attachments)
      .values({ ...dto, noteId })
      .returning();
    const uploadUrl = await this.storage.uploadUrl(keyOf(attachment), dto.contentType, dto.size);
    return { attachment, uploadUrl };
  }

  /** The client says the file is there. Check it before believing it. */
  async complete(userId: string, noteId: string, id: string): Promise<Attachment> {
    const attachment = await this.findOne(userId, noteId, id);
    if (!(await this.storage.exists(keyOf(attachment)))) {
      throw new ConflictException('The file has not been uploaded yet');
    }
    const [completed] = await this.db
      .update(attachments)
      .set({ uploadedAt: new Date() })
      .where(eq(attachments.id, id))
      .returning();
    return completed ?? notFound();
  }

  async downloadUrl(userId: string, noteId: string, id: string): Promise<{ url: string }> {
    const attachment = await this.findOne(userId, noteId, id);
    if (!attachment.uploadedAt) {
      notFound();
    }
    return { url: await this.storage.downloadUrl(keyOf(attachment), attachment.filename) };
  }

  /** The row goes first: a leftover file is harmless, a row without its file is not. */
  async remove(userId: string, noteId: string, id: string): Promise<void> {
    const attachment = await this.findOne(userId, noteId, id);
    await this.db.delete(attachments).where(eq(attachments.id, id));
    await this.storage.delete(keyOf(attachment));
  }

  private async findOne(userId: string, noteId: string, id: string): Promise<Attachment> {
    // Answers 404 when the note isn't the caller's.
    await this.notes.findOne(userId, noteId);
    const [attachment] = await this.db
      .select()
      .from(attachments)
      .where(and(eq(attachments.id, id), eq(attachments.noteId, noteId)));
    return attachment ?? notFound();
  }
}

const keyOf = ({ noteId, id }: Attachment) => `notes/${noteId}/${id}`;

function notFound(): never {
  throw new NotFoundException('Attachment not found');
}
```

Every method starts by asking `NotesService` for the note, which already answers 404 for a stranger. There is one rule about who may see a note, in one place, and attachments follow it.

Create `api/src/attachments/attachments.controller.ts`:

```typescript
import { CurrentUser } from '@nestjs/authentication';
import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { createAttachmentSchema, type CreateAttachmentDto } from './attachments.schemas.js';
import { AttachmentsService } from './attachments.service.js';

const uuid = { schema: z.uuid() };

@Controller('notes/:noteId/attachments')
export class AttachmentsController {
  constructor(private readonly attachmentsService: AttachmentsService) {}

  @Get()
  findAll(@CurrentUser('id') userId: string, @Param('noteId', uuid) noteId: string) {
    return this.attachmentsService.findAll(userId, noteId);
  }

  @Post()
  create(
    @CurrentUser('id') userId: string,
    @Param('noteId', uuid) noteId: string,
    @Body({ schema: createAttachmentSchema }) dto: CreateAttachmentDto,
  ) {
    return this.attachmentsService.create(userId, noteId, dto);
  }

  @Post(':id/complete')
  @HttpCode(200)
  complete(
    @CurrentUser('id') userId: string,
    @Param('noteId', uuid) noteId: string,
    @Param('id', uuid) id: string,
  ) {
    return this.attachmentsService.complete(userId, noteId, id);
  }

  @Get(':id/download')
  download(
    @CurrentUser('id') userId: string,
    @Param('noteId', uuid) noteId: string,
    @Param('id', uuid) id: string,
  ) {
    return this.attachmentsService.downloadUrl(userId, noteId, id);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(
    @CurrentUser('id') userId: string,
    @Param('noteId', uuid) noteId: string,
    @Param('id', uuid) id: string,
  ) {
    return this.attachmentsService.remove(userId, noteId, id);
  }
}
```

Create `api/src/attachments/attachments.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { NotesModule } from '../notes/notes.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { AttachmentsController } from './attachments.controller.js';
import { AttachmentsService } from './attachments.service.js';

@Module({
  imports: [NotesModule, StorageModule],
  controllers: [AttachmentsController],
  providers: [AttachmentsService],
})
export class AttachmentsModule {}
```

Replace `api/src/notes/notes.module.ts`, which now shares its service and uses the storage:

```typescript
import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module.js';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';

@Module({
  imports: [StorageModule],
  controllers: [NotesController],
  providers: [NotesService],
  exports: [NotesService],
})
export class NotesModule {}
```

In `api/src/app.module.ts`, add the import, and put `AttachmentsModule` after `NotesModule` in the `imports` list:

```typescript
import { AttachmentsModule } from './attachments/attachments.module.js';
```

### Step 6: Clean up when a note is deleted

When a note is deleted, `cascade` removes its attachment rows, but Postgres knows nothing about the bucket. In `api/src/notes/notes.service.ts`, change the first line of imports and add one more:

```typescript
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { StorageService } from '../storage/storage.service.js';
```

Replace the constructor:

```typescript
  private readonly logger = new Logger(NotesService.name);

  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    private readonly storage: StorageService,
  ) {}
```

And replace `remove()`:

```typescript
  async remove(ownerId: string, id: string): Promise<void> {
    const deleted = await this.db.delete(notes).where(this.owned(ownerId, id)).returning({ id: notes.id });
    if (deleted.length === 0) {
      notFound();
    }
    try {
      await this.storage.deleteAll(`notes/${id}/`);
    } catch (error) {
      // The note is gone, which is what the user asked for. Only unused files remain.
      this.logger.warn(`Files of note ${id} were not deleted: ${(error as Error).message}`);
    }
  }
```

### Step 7: Test the rules

In `api/vitest.config.ts`, add a bucket name to `env`. The tests never contact it.

```typescript
      S3_BUCKET: 'unused-in-tests',
```

Create `api/test/attachments.spec.ts`. The storage is replaced by a small fake, because these tests are about your rules, not about the storage:

```typescript
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { StorageService } from '../src/storage/storage.service.js';
import { createTestApp } from './test-app.js';

describe('Attachments', () => {
  let api: Awaited<ReturnType<typeof createTestApp>>;
  const file = { filename: 'photo.png', contentType: 'image/png', size: 5 };

  const exists = vi.spyOn(StorageService.prototype, 'exists');
  const deleteAll = vi.spyOn(StorageService.prototype, 'deleteAll').mockResolvedValue();
  vi.spyOn(StorageService.prototype, 'uploadUrl').mockResolvedValue('http://upload');
  vi.spyOn(StorageService.prototype, 'downloadUrl').mockResolvedValue('http://download');

  beforeAll(async () => {
    api = await createTestApp();
  });
  afterAll(() => api.close());

  it('shows a file only after it has arrived in storage', async () => {
    const ada = await api.signUp('ada@example.com');
    const note = (await api.send('POST', '/notes', { title: 'Trip' }, ada)).json<{ id: string }>();
    const list = `/notes/${note.id}/attachments`;
    const created = await api.send('POST', list, file, ada);
    expect(created.json()).toMatchObject({ uploadUrl: 'http://upload', attachment: { uploadedAt: null } });
    const url = `${list}/${created.json<{ attachment: { id: string } }>().attachment.id}`;

    exists.mockResolvedValue(false);
    expect((await api.send('POST', `${url}/complete`, undefined, ada)).statusCode).toBe(409);
    expect((await api.send('GET', list, undefined, ada)).json()).toEqual([]);
    expect((await api.send('GET', `${url}/download`, undefined, ada)).statusCode).toBe(404);

    exists.mockResolvedValue(true);
    expect((await api.send('POST', `${url}/complete`, undefined, ada)).statusCode).toBe(200);
    expect((await api.send('GET', list, undefined, ada)).json()).toMatchObject([file]);
    expect((await api.send('GET', `${url}/download`, undefined, ada)).json()).toEqual({ url: 'http://download' });

    await api.send('DELETE', `/notes/${note.id}`, undefined, ada);
    expect(deleteAll).toHaveBeenCalledWith(`notes/${note.id}/`);
  });

  it("keeps strangers away from a note's files", async () => {
    const carol = await api.signUp('carol@example.com');
    const bob = await api.signUp('bob@example.com');
    const note = (await api.send('POST', '/notes', { title: 'Private' }, carol)).json<{ id: string }>();
    const list = `/notes/${note.id}/attachments`;
    const created = await api.send('POST', list, file, carol);
    const url = `${list}/${created.json<{ attachment: { id: string } }>().attachment.id}`;

    expect((await api.send('GET', list, undefined, bob)).statusCode).toBe(404);
    expect((await api.send('POST', list, file, bob)).statusCode).toBe(404);
    expect((await api.send('GET', `${url}/download`, undefined, bob)).statusCode).toBe(404);
    expect((await api.send('DELETE', url, undefined, bob)).statusCode).toBe(404);
  });

  it('refuses files that are too large', async () => {
    const dave = await api.signUp('dave@example.com');
    const note = (await api.send('POST', '/notes', { title: 'Big' }, dave)).json<{ id: string }>();
    const big = { ...file, size: 11 * 1024 * 1024 };
    expect((await api.send('POST', `/notes/${note.id}/attachments`, big, dave)).statusCode).toBe(400);
  });
});
```

```bash
npm test
```

### Step 8: Run it and save your work

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 3: file attachments in object storage"
git tag stage-3
git push origin main
git push origin stage-3
```

## Checkpoint

From this stage on, a few lines of bash copy the values for you. Run everything in one terminal (Git Bash or WSL on Windows), from `notes-aws/`.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }

# 1. Sign up someone new and create a note
TOKEN=$(curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d '{"email":"files@example.com","password":"correct horse battery"}' | field accessToken)
AUTH="Authorization: Bearer $TOKEN"
NOTE=$(curl -s -X POST $API/notes -H "$AUTH" -H "$JSON" -d '{"title":"With a file"}' | field id)

# 2. Ask for an upload link
printf 'Hello, S3!' > hello.txt
CREATED=$(curl -s -X POST $API/notes/$NOTE/attachments -H "$AUTH" -H "$JSON" \
  -d '{"filename":"hello.txt","contentType":"text/plain","size":10}')
FILE=$(echo "$CREATED" | field attachment.id)
UPLOAD=$(echo "$CREATED" | field uploadUrl)
echo "$UPLOAD"

# 3. Say "done" too early
curl -s -X POST $API/notes/$NOTE/attachments/$FILE/complete -H "$AUTH"; echo

# 4. Upload straight to the storage, then say "done"
curl -s -w "%{http_code}\n" -X PUT "$UPLOAD" -H "Content-Type: text/plain" --data-binary @hello.txt
curl -s -X POST $API/notes/$NOTE/attachments/$FILE/complete -H "$AUTH"; echo

# 5. List the files and download one, without a token
curl -s $API/notes/$NOTE/attachments -H "$AUTH"; echo
DOWNLOAD=$(curl -s $API/notes/$NOTE/attachments/$FILE/download -H "$AUTH" | field url)
curl -i "$DOWNLOAD"; echo

# 6. The file is in the bucket
docker compose exec ministack awslocal s3 ls --recursive s3://notes-files

# A browser at localhost:4200 may upload, and other websites may not
for ORIGIN in http://localhost:4200 http://localhost:9999; do
  curl -s -o /dev/null -w "$ORIGIN %{http_code}\n" -X OPTIONS "$UPLOAD" -H "Origin: $ORIGIN" \
    -H "Access-Control-Request-Method: PUT" -H "Access-Control-Request-Headers: content-type"
done

# 7. Delete the note: the file goes too
curl -s -w "%{http_code}\n" -X DELETE $API/notes/$NOTE -H "$AUTH"
docker compose exec ministack awslocal s3 ls --recursive s3://notes-files
rm hello.txt
```

You are done with Stage 3 when every item below is true:

- [ ] The upload link starts with `http://localhost:4566`, not `http://ministack:4566`
- [ ] Completing before the upload returns `409`
- [ ] The upload returns `200`, and completing it returns the attachment with an `uploadedAt`
- [ ] The download returns `Hello, S3!` with a `Content-Disposition` header that holds the filename
- [ ] The bucket holds one file, and none after you delete the note
- [ ] The browser check prints `200` for `localhost:4200` and `403` for the other address
- [ ] `npm test` passes
- [ ] Your work is committed and tagged `stage-3`

## Break it on purpose

For these, run steps 1 and 2 of the Checkpoint again with a new email, to get a fresh `UPLOAD` link.

1. **Upload something else.** Send a longer file: `curl -X PUT "$UPLOAD" -H "Content-Type: text/plain" -d "This is more than ten bytes"`. MiniStack answers `403` with `SignatureDoesNotMatch`, as S3 does. The size you announced is part of the signature, so nobody can ask for a 10-byte link and store a gigabyte.
2. **Change the address.** Replace `localhost` with `127.0.0.1` in the link. It is the same computer, but the signature covers the exact host name, so you get `403` again. This is why the API needs `S3_PUBLIC_ENDPOINT`.
3. **Pass a link around.** Open the download link in a private browser window. It works with no token at all. Try it again after five minutes, and it says `Request has expired`.
4. **Stop the storage.** Run `docker compose stop ministack`. Notes still work, and the API even hands out upload links, because signing needs no connection. Uploading fails, and so does `complete`. Start it again with `docker compose start ministack`.
5. **Abandon an upload.** Ask for a link and don’t use it. The list of attachments stays empty, but the row exists: `docker compose exec db psql -U notes -d notes -c "SELECT filename, uploaded_at FROM attachments"`. A real product would delete rows like this one after a day.
6. **Ask for too much.** In `infra/local/api-policy.json`, remove `"s3:PutObject"` and run `docker compose run --rm setup-storage`. The API still hands out links, but uploading with one now fails with `403`, because a link is only worth what its signer may do. Put it back and run the command again.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `SignatureDoesNotMatch` when uploading | The `Content-Type` or size differs from what you asked for, or the link was changed or cut off | Send the same type, use `--data-binary`, and keep the quotes around `"$UPLOAD"` |
| The link starts with `http://ministack:4566` | `S3_PUBLIC_ENDPOINT` is missing under `api` in `docker-compose.yml` | Recheck Step 1 |
| `Config validation error: S3_BUCKET` | `api/.env` or `vitest.config.ts` is missing the setting | Recheck Steps 2 and 7 |
| `NoSuchBucket` | `setup-storage` didn’t run | Run `docker compose up -d setup-storage`, and check `docker compose logs setup-storage` |
| `InvalidAccessKeyId`, or uploads fail after `docker compose down -v` | The key in `api/.env` doesn’t exist. `-v` also deletes the user and its keys | Create a new key as in Step 1, put it in `api/.env`, then run `docker compose up -d` |
| `AccessDenied` | The API’s user lacks a permission | Compare `infra/local/api-policy.json` with Step 1, then run `docker compose run --rm setup-storage` |
| `curl` can upload but the browser reports a CORS error | The page’s address isn’t in the bucket’s rule | Add it to `infra/local/cors.json`, then run `docker compose run --rm setup-storage` |
| `Request has expired` | The link is more than five minutes old | Ask for a new one |
| `port is already allocated` for 4566 | Another program uses the port, often LocalStack | Stop it, or change the left-hand port and `S3_PUBLIC_ENDPOINT` together |

When this stage works, move on to [Stage 4](stage-4-load-balancing.md).

---

[Back to the overview](README.md)
