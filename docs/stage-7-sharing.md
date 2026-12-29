# Stage 7: Sharing notes (optional)

## Goal

By the end of this stage, a user can share a note with another user, who may then read it, or read and edit it. Files attached to the note follow the same rules. When two people edit at once, nobody’s text is silently overwritten. You will write permission rules of your own, which makes AWS’s permission system in Stage 8 much easier to understand. Expect this stage to take two to three hours.

This stage is optional: Stage 8 works with or without it.

### Read alongside

The [NestJS chapter on authorization](https://docs.nestjs.com/security/authorization) shows ways to organise permission rules as an app grows. This lesson keeps them in one small file. In AWS’s documentation, the page on [IAM policy evaluation](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html) describes how AWS answers the same question that your `can()` function answers here.

## Concepts

### Who can do what to which resource

Every permission system answers one question: may **this person** do **this action** to **this thing**? Until now the answer was simple, since only the owner could do anything. Now each person has a role for each note:

| Role | Read | Edit | Delete | Share |
| --- | --- | --- | --- | --- |
| `owner` | Yes | Yes | Yes | Yes |
| `edit` | Yes | Yes | No | No |
| `read` | Yes | No | No | No |
| No role | No | No | No | No |

The last row is called **default deny**: whatever isn’t explicitly allowed is refused. AWS’s **IAM** works the same way:

| In this app | In IAM |
| --- | --- |
| The signed-in user | The **principal** |
| `read`, `edit`, `delete`, `share` | The **action**, such as `s3:GetObject` |
| The note | The **resource**, such as `arn:aws:s3:::my-bucket/notes/7/photo` |
| The rows in the `shares` table | A **resource policy**, such as an S3 bucket policy |
| No role means no access | Everything is denied unless a policy allows it |

### 404 or 403?

- Someone with **no role** gets `404 Not Found`, as before. The API doesn’t reveal that the note exists.
- Someone who can read a note but not edit it gets `403 Forbidden`. They already know it exists, so an honest answer is more helpful.

### A table between two tables

One note can be shared with many users, and one user can have many shared notes. This is a **many-to-many** relation, and SQL stores it in a table of its own, with one row for each pair:

| `note_id` | `user_id` | `permission` |
| --- | --- | --- |
| note 7 | Bob | `read` |
| note 7 | Cara | `edit` |
| note 9 | Bob | `edit` |

The primary key is the **pair**, so Bob can’t be on the list for note 7 twice. Both columns are foreign keys with `ON DELETE CASCADE`: when the note or the user goes, so do the rows. No code has to remember that.

A **join** combines the tables in one query: “give me this note, together with the row that says what this user may do with it”. If there is no such row and the user isn’t the owner, the query returns nothing.

### Lost updates

Until now, only a note’s owner changed it. Now two people can, at the same time:

1. Ada and Bob both open the note. It says “v1”.
2. Bob saves “v1, and Bob’s idea”.
3. Ada saves “v1, and Ada’s idea”. Bob’s text is gone, and nobody gets an error.

This is a **lost update**. A transaction doesn’t help, because the reading and the saving are two separate requests with minutes in between. Instead, every note gets a **version** number that goes up by one with each change. When saving, the client says which version it was looking at, and the API saves only if that is still the current one. Otherwise it answers `409 Conflict`, and the user can look at the new text first.

This is called **optimistic concurrency**: nobody is locked out while someone else is typing, and the rare clash is noticed when it happens.

## Steps

Start from your finished, tagged Stage 6. Run npm commands inside `api/` and `docker compose` commands in `notes-aws/`.

### Step 1: Store shares and versions

In `api/src/database/schemas.ts`, add `primaryKey` to the import from `drizzle-orm/pg-core`. Then add this column to the `notes` table, below `body`:

```typescript
    // Goes up by one with every change.
    version: integer('version').notNull().default(1),
```

And add this at the end of the file:

```typescript
/** Who else may use a note. The owner isn't in here. */
export const shares = pgTable(
  'shares',
  {
    noteId: uuid('note_id')
      .notNull()
      .references(() => notes.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    permission: text('permission', { enum: ['read', 'edit'] }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.noteId, table.userId] }),
    // The primary key finds the users of a note. This one finds the notes of a user.
    index('shares_user_id_idx').on(table.userId),
  ],
);

export type Permission = (typeof shares.$inferSelect)['permission'];
```

Create the migration and apply it:

```bash
npm run db:generate -- --name=sharing
npm run db:migrate
```

Existing notes get version 1 and no shares, so nothing changes for them.

### Step 2: Write the permission rules

Create `api/src/notes/note-permissions.ts`. All the rules are in one table, so you can read them at a glance and change them in one place.

```typescript
import type { Permission } from '../database/schemas.js';

export type Role = 'owner' | Permission;
export type Action = 'read' | 'edit' | 'delete' | 'share';

const ALLOWED: Record<Role, Action[]> = {
  owner: ['read', 'edit', 'delete', 'share'],
  edit: ['read', 'edit'],
  read: ['read'],
};

export const can = (role: Role, action: Action): boolean => ALLOWED[role].includes(action);
```

### Step 3: Use the rules for notes

In `api/src/notes/notes.schemas.ts`, let an update name the version it is based on:

```typescript
export const updateNoteSchema = z
  .object({ title, body, version: z.number().int().positive() })
  .partial();
```

It is optional, like the other fields, so programs written before this stage keep working. They also keep overwriting each other, so once your own frontend always sends it, make it required.

In `api/src/notes/notes.service.ts`, replace the two lines that import from `@nestjs/common` and `drizzle-orm`, and the one that imports from `schemas.js`. Then add the import of the rules:

```typescript
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNotNull, or, sql } from 'drizzle-orm';
import { notes, shares, type Note } from '../database/schemas.js';
import { can, type Action, type Role } from './note-permissions.js';
```

Below the imports, add the type of a note as one user sees it:

```typescript
/** A note, and what the user who asked may do with it. */
export type NoteView = Note & { role: Role };
```

Replace `findOne()`. This one method now decides about every single note:

```typescript
  /** The note, if this user may do this to it. Every request for an existing note comes through here. */
  async findOne(userId: string, id: string, action: Action): Promise<NoteView> {
    const [row] = await this.db
      .select({ note: notes, permission: shares.permission })
      .from(notes)
      .leftJoin(shares, and(eq(shares.noteId, notes.id), eq(shares.userId, userId)))
      .where(and(eq(notes.id, id), or(eq(notes.ownerId, userId), isNotNull(shares.permission))));
    if (!row) {
      notFound();
    }
    const role = row.note.ownerId === userId ? 'owner' : row.permission!;
    if (!can(role, action)) {
      throw new ForbiddenException(`You may not ${action} this note`);
    }
    return { ...row.note, role };
  }

  /** Notes that others shared with this user, newest first. */
  async findShared(userId: string, { limit, offset }: ListNotesQuery): Promise<NoteView[]> {
    const rows = await this.db
      .select({ note: notes, role: shares.permission })
      .from(shares)
      .innerJoin(notes, eq(notes.id, shares.noteId))
      .where(eq(shares.userId, userId))
      .orderBy(desc(notes.createdAt), desc(notes.id))
      .limit(limit)
      .offset(offset);
    return rows.map(({ note, role }) => ({ ...note, role }));
  }
```

A **left join** keeps the note even when there is no matching row in `shares`, which is the normal case for its owner. An **inner join** keeps only pairs that exist on both sides, which is what a list of shared notes needs.

The third parameter of `findOne()` has no default on purpose. Your build now fails everywhere it is missing, so you have to decide about each place. A default of `'read'` would have let Bob delete files in the next step, without any error.

Replace `update()`:

```typescript
  async update(userId: string, id: string, { version, ...changes }: UpdateNoteDto): Promise<NoteView> {
    const { role } = await this.findOne(userId, id, 'edit');
    const note = await this.db.transaction(async (tx) => {
      // The version is checked and raised in one statement, so only one of two editors can win.
      const [updated] = await tx
        .update(notes)
        .set({ ...changes, version: sql`${notes.version} + 1`, updatedAt: new Date() })
        .where(and(eq(notes.id, id), version ? eq(notes.version, version) : undefined))
        .returning();
      if (!updated) {
        throw new ConflictException('Someone else changed this note. Load it again first.');
      }
      await announce(tx, 'note.updated', updated);
      return updated;
    });
    // The owner's list, whoever made the change.
    await this.cache.invalidate(listKey(note.ownerId));
    return { ...note, role };
  }
```

In `remove()`, rename the first parameter to `userId`, add the check as its first line, and use the note’s ID alone in the `delete`. Only owners pass the check, so the user is also the one whose list changes:

```typescript
  async remove(userId: string, id: string): Promise<void> {
    await this.findOne(userId, id, 'delete');
    await this.db.transaction(async (tx) => {
      const [deleted] = await tx.delete(notes).where(eq(notes.id, id)).returning();
      if (!deleted) {
        notFound();
      }
      await announce(tx, 'note.deleted', deleted);
    });
    await this.cache.invalidate(listKey(userId));
```

The rest of `remove()` stays the same. Delete the private method `owned()`, which nothing uses any more.

`findShared()` isn’t cached. Every change to a note would have to clear the list of everyone it is shared with, and forgetting one would show people a note they have just lost access to. A query with an index is fast enough.

In `api/src/notes/notes.controller.ts`, replace the `findOne` route with these two. `shared` must come before `:id`, because Nest uses the first route that matches, and would otherwise treat “shared” as a note’s ID:

```typescript
  @Get('shared')
  findShared(@CurrentUser('id') userId: string, @Query({ schema: listNotesQuerySchema }) query: ListNotesQuery) {
    return this.notesService.findShared(userId, query);
  }

  @Get(':id')
  findOne(@CurrentUser('id') userId: string, @Param('id', noteId) id: string) {
    return this.notesService.findOne(userId, id, 'read');
  }
```

### Step 4: Use the rules for files

`npm run build` now reports errors in `api/src/attachments/attachments.service.ts`, one for each place that has to decide. Looking at files needs `read`, and changing them needs `edit`. Import the type:

```typescript
import type { Action } from '../notes/note-permissions.js';
```

Then make these changes:

| Method | Its first line becomes |
| --- | --- |
| `findAll()` | `await this.notes.findOne(userId, noteId, 'read');` |
| `create()` | `await this.notes.findOne(userId, noteId, 'edit');` |
| `complete()` | `const attachment = await this.findOne(userId, noteId, id, 'edit');` |
| `downloadUrl()` | `const attachment = await this.findOne(userId, noteId, id, 'read');` |
| `remove()` | `const attachment = await this.findOne(userId, noteId, id, 'edit');` |

And the start of the private `findOne()` at the bottom:

```typescript
  private async findOne(userId: string, noteId: string, id: string, action: Action): Promise<Attachment> {
    // Answers 404 or 403 when the user may not do this to the note.
    await this.notes.findOne(userId, noteId, action);
```

The files needed no permission system of their own, because in Stage 3 every method already started by asking for the note.

### Step 5: Share and unshare

People share with an email address, not a user ID. In `api/src/users/users.repository.ts`, add this method after `findById()`:

```typescript
  async findByEmail(email: string): Promise<User | null> {
    const [user] = await this.db.select(columns).from(users).where(eq(users.email, normalize(email)));
    return user ?? null;
  }
```

Create `api/src/notes/shares.service.ts`:

```typescript
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { shares, users, type Permission } from '../database/schemas.js';
import { UsersRepository } from '../users/users.repository.js';
import { NotesService } from './notes.service.js';

export const shareNoteSchema = z.object({ email: z.email(), permission: z.enum(['read', 'edit']) });
export type ShareNoteDto = z.infer<typeof shareNoteSchema>;

export interface ShareView {
  userId: string;
  email: string;
  permission: Permission;
}

@Injectable()
export class SharesService {
  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    private readonly notes: NotesService,
    private readonly usersRepository: UsersRepository,
  ) {}

  async findAll(userId: string, noteId: string): Promise<ShareView[]> {
    await this.notes.findOne(userId, noteId, 'share');
    return this.db
      .select({ userId: users.id, email: users.email, permission: shares.permission })
      .from(shares)
      .innerJoin(users, eq(users.id, shares.userId))
      .where(eq(shares.noteId, noteId))
      .orderBy(asc(users.email));
  }

  /** Shares a note, or changes the permission of someone who has it already. */
  async share(userId: string, noteId: string, { email, permission }: ShareNoteDto): Promise<ShareView> {
    const note = await this.notes.findOne(userId, noteId, 'share');
    const target = await this.usersRepository.findByEmail(email);
    if (!target) {
      throw new NotFoundException('No user with that email');
    }
    if (target.id === note.ownerId) {
      throw new BadRequestException('The owner already has full access');
    }
    await this.db
      .insert(shares)
      .values({ noteId, userId: target.id, permission })
      .onConflictDoUpdate({ target: [shares.noteId, shares.userId], set: { permission } });
    return { userId: target.id, email: target.email, permission };
  }

  async unshare(userId: string, noteId: string, targetId: string): Promise<void> {
    await this.notes.findOne(userId, noteId, 'share');
    await this.db.delete(shares).where(and(eq(shares.noteId, noteId), eq(shares.userId, targetId)));
  }
}
```

`onConflictDoUpdate` is called an **upsert**: insert the row, or update it when the pair exists already. Sharing twice changes the permission instead of failing.

Create `api/src/notes/shares.controller.ts`:

```typescript
import { CurrentUser } from '@nestjs/authentication';
import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { z } from 'zod';
import { shareNoteSchema, SharesService, type ShareNoteDto } from './shares.service.js';

const uuid = { schema: z.uuid() };

@Controller('notes/:noteId/shares')
// The "account" limit is for guessing passwords. Here the email in the body is somebody else's.
@SkipThrottle({ account: true })
export class SharesController {
  constructor(private readonly sharesService: SharesService) {}

  @Get()
  findAll(@CurrentUser('id') userId: string, @Param('noteId', uuid) noteId: string) {
    return this.sharesService.findAll(userId, noteId);
  }

  @Put()
  share(
    @CurrentUser('id') userId: string,
    @Param('noteId', uuid) noteId: string,
    @Body({ schema: shareNoteSchema }) dto: ShareNoteDto,
  ) {
    return this.sharesService.share(userId, noteId, dto);
  }

  @Delete(':targetId')
  @HttpCode(204)
  unshare(
    @CurrentUser('id') userId: string,
    @Param('noteId', uuid) noteId: string,
    @Param('targetId', uuid) targetId: string,
  ) {
    return this.sharesService.unshare(userId, noteId, targetId);
  }
}
```

Replace `api/src/notes/notes.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { UsersModule } from '../users/users.module.js';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';
import { SharesController } from './shares.controller.js';
import { SharesService } from './shares.service.js';

@Module({
  imports: [StorageModule, RedisModule, UsersModule],
  controllers: [NotesController, SharesController],
  providers: [NotesService, SharesService],
  exports: [NotesService],
})
export class NotesModule {}
```

### Step 6: Test the rules

Permission rules are the part of an app where a small slip does the most harm, so test every role against every action. In `api/test/test-app.ts`, add `'PUT'` to the list of methods that `send` accepts:

```typescript
  const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, user?: Tokens) =>
```

Create `api/test/sharing.spec.ts`:

```typescript
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { StorageService } from '../src/storage/storage.service.js';
import { createTestApp, type Tokens } from './test-app.js';

describe('Sharing', () => {
  let api: Awaited<ReturnType<typeof createTestApp>>;
  let ada: Tokens;
  let bob: Tokens;

  vi.spyOn(StorageService.prototype, 'deleteAll').mockResolvedValue();
  vi.spyOn(StorageService.prototype, 'uploadUrl').mockResolvedValue('http://upload');

  beforeAll(async () => {
    api = await createTestApp();
    ada = await api.signUp('ada@example.com');
    bob = await api.signUp('bob@example.com');
  });
  afterAll(() => api.close());

  const newNote = async () =>
    `/notes/${(await api.send('POST', '/notes', { title: 'Plan', body: 'v1' }, ada)).json<{ id: string }>().id}`;
  const shareWithBob = (url: string, permission: string) =>
    api.send('PUT', `${url}/shares`, { email: 'bob@example.com', permission }, ada);

  it.each([
    // role, read, edit, attach a file, share, delete
    [null, 404, 404, 404, 404, 404],
    ['read', 200, 403, 403, 403, 403],
    ['edit', 200, 200, 201, 403, 403],
  ])('gives the role %s exactly its rights', async (role, read, edit, attach, share, remove) => {
    const url = await newNote();
    if (role) {
      expect((await shareWithBob(url, role)).statusCode).toBe(200);
    }
    const file = { filename: 'a.png', contentType: 'image/png', size: 5 };
    const cara = { email: 'cara@example.com', permission: 'read' };

    expect((await api.send('GET', url, undefined, bob)).statusCode).toBe(read);
    expect((await api.send('GET', `${url}/attachments`, undefined, bob)).statusCode).toBe(read);
    expect((await api.send('PATCH', url, { body: 'by Bob' }, bob)).statusCode).toBe(edit);
    expect((await api.send('POST', `${url}/attachments`, file, bob)).statusCode).toBe(attach);
    expect((await api.send('PUT', `${url}/shares`, cara, bob)).statusCode).toBe(share);
    expect((await api.send('GET', `${url}/shares`, undefined, bob)).statusCode).toBe(share);
    expect((await api.send('DELETE', url, undefined, bob)).statusCode).toBe(remove);
  });

  it('takes access away', async () => {
    const url = await newNote();
    const { userId } = (await shareWithBob(url, 'edit')).json<{ userId: string }>();
    expect((await api.send('GET', url, undefined, bob)).json()).toMatchObject({ role: 'edit' });

    expect((await api.send('DELETE', `${url}/shares/${userId}`, undefined, ada)).statusCode).toBe(204);
    expect((await api.send('GET', url, undefined, bob)).statusCode).toBe(404);
  });

  it('refuses to overwrite a change nobody has seen', async () => {
    const url = await newNote();
    await shareWithBob(url, 'edit');
    const save = (user: Tokens, body: string) => api.send('PATCH', url, { body, version: 1 }, user);

    const results = await Promise.all([save(ada, 'by Ada'), save(bob, 'by Bob')]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    expect((await api.send('GET', url, undefined, ada)).json()).toMatchObject({ version: 2 });
  });
});
```

```bash
npm test
```

### Step 7: Run it and save your work

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 7: sharing notes"
git tag stage-7
git push origin main
git push origin stage-7
```

## Checkpoint

Run these in Git Bash or WSL on Windows. The script signs up three new users each time, so you can repeat it. After a few runs you meet your own limit of ten sign-ups an hour. Clear it with `docker compose exec redis redis-cli flushall`.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
RUN=$(date +%s)
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
signup() { curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d "{\"email\":\"$1-$RUN@example.com\",\"password\":\"correct horse battery\"}" | field accessToken; }
# call <token> <method> <path> [body]: prints the status code and the response
call() { curl -s -o response.txt -w "%{http_code} " -X $2 $API$3 -H "Authorization: Bearer $1" \
  -H "$JSON" ${4:+-d "$4"}; cat response.txt; echo; rm response.txt; }

ADA=$(signup ada); BOB=$(signup bob); CARA=$(signup cara)
BOB_ID=$(curl -s $API/me -H "Authorization: Bearer $BOB" | field id)
ID=$(curl -s -X POST $API/notes -H "Authorization: Bearer $ADA" -H "$JSON" \
  -d '{"title":"Plan","body":"v1"}' | field id)
curl -s -o /dev/null $API/notes -H "Authorization: Bearer $ADA"   # fills Ada's cache

# 1. Before sharing, Bob can't see the note
call $BOB GET /notes/$ID

# 2. Ada shares it as read-only: Bob can read, but not edit
call $ADA PUT /notes/$ID/shares "{\"email\":\"bob-$RUN@example.com\",\"permission\":\"read\"}"
call $BOB GET /notes/$ID
call $BOB GET /notes/shared
call $BOB PATCH /notes/$ID '{"body":"changed by Bob"}'

# 3. Ada lets him edit. He still can't delete it, or share it with Cara
call $ADA PUT /notes/$ID/shares "{\"email\":\"bob-$RUN@example.com\",\"permission\":\"edit\"}"
call $BOB PATCH /notes/$ID '{"body":"changed by Bob","version":1}'
call $BOB DELETE /notes/$ID
call $BOB PUT /notes/$ID/shares "{\"email\":\"cara-$RUN@example.com\",\"permission\":\"read\"}"

# 4. Ada sees Bob's change in her list at once, and who has access
call $ADA GET /notes
call $ADA GET /notes/$ID/shares

# 5. Ada still had version 1 open. Her save is refused until she has seen version 2
call $ADA PATCH /notes/$ID '{"body":"changed by Ada","version":1}'
call $ADA PATCH /notes/$ID '{"body":"changed by Bob, then Ada","version":2}'

# 6. Cara has no access at all
call $CARA GET /notes/$ID
call $CARA PATCH /notes/$ID '{"title":"x"}'
call $CARA GET /notes/$ID/attachments

# 7. Ada takes Bob's access away
call $ADA DELETE /notes/$ID/shares/$BOB_ID
call $BOB GET /notes/$ID
call $BOB GET /notes/shared
```

You are done with Stage 7 when every item below is true:

- [ ] Before sharing, Bob gets `404`
- [ ] With `read`, Bob gets `200` for the note, with `"role":"read"`, and `403` when he edits it
- [ ] With `edit`, Bob’s change succeeds, but deleting and sharing both return `403`
- [ ] Ada’s list shows Bob’s text straight away
- [ ] Ada’s first save returns `409`, and the second one `200` with `"version":3`
- [ ] Cara gets `404` for everything, never `403`
- [ ] After Ada removes him, Bob gets `404` and an empty list
- [ ] `npm test` passes
- [ ] Your work is committed and tagged `stage-7`

## Break it on purpose

1. **Give away one word too much.** Add `'delete'` to the `edit` row in `note-permissions.ts` and run `npm test`. The test for `edit` fails, because deleting returned `204`. One word in a table was the whole difference. IAM policies are like that too, so read them slowly. Undo the change.
2. **Lose an update.** Repeat step 5 of the Checkpoint without `version`. Both saves succeed, and the text in between is gone. That is what every app without this check does, all day long, without an error anywhere.
3. **Clear the wrong cache.** In `update()`, change `listKey(note.ownerId)` to `listKey(userId)`, rebuild, and run the Checkpoint. In step 4, Ada’s list still shows `v1`, for up to a minute. As long as everyone edited only their own notes, both versions were correct. New features break old shortcuts. Undo the change.
4. **Leave nothing behind.** Share a note, then delete it as Ada, and look at the table:

   ```bash
   docker compose exec db psql -U notes -d notes -c "SELECT * FROM shares"
   ```

   Its row is gone, although no code of yours deletes it. The foreign key did.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `GET /notes/shared` returns `400` | The `:id` route comes before `shared` | Move `@Get('shared')` up in the controller |
| `404 No user with that email` | They haven’t signed up, or the address has a typo | Sign them up first |
| `Expected 3 arguments, but got 2` during the build | A call to `findOne()` doesn’t say which action it is for | Recheck Step 4 |
| `Nest can't resolve dependencies of the SharesService` | `UsersModule` is missing from `NotesModule` | Recheck the end of Step 5 |
| `column "version" does not exist` | The migration wasn’t created or applied | Recheck Step 1, and `docker compose logs migrate` |
| Sharing with the same person returns `429` | The “account” limit counts it as a sign-in | Recheck `@SkipThrottle` in `shares.controller.ts` |
| Changes by Bob show up late in Ada’s list | The wrong user’s cache is cleared | `update()` must invalidate the **owner’s** list |

Sharing has a side effect worth knowing: `No user with that email` tells people who has an account here. Sign-up already reveals the same thing with its `409`. An app that must keep this secret would answer “invitation sent” either way, and tell the other person by email.

When this stage works, move on to [Stage 8](stage-8-migrate-to-aws.md).

---

[Back to the overview](README.md)
