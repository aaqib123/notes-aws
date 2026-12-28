# Stage 7: Sharing notes (optional)

## Goal

By the end of this stage, a user can share a note with another user, who may then read it, or read and edit it. You will write permission rules of your own, which makes AWS’s permission system in Stage 8 much easier to understand. Expect this stage to take two to three hours.

This stage is optional: Stage 8 works with or without it.

### Read alongside

The [NestJS chapter on authorization](https://docs.nestjs.com/security/authorization) shows ways to organise permission rules as an app grows. This lesson keeps them in one small file. In AWS’s documentation, the page on [IAM policy evaluation](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html) describes how AWS answers the same question that your `can()` function answers here.

## Concepts

### Who can do what to which resource

Every permission system answers one question: may **this person** do **this action** to **this thing**? Until now the answer was simple, since only the owner could do anything. Now each note has roles:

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
| The note | The **resource**, such as `arn:aws:s3:::my-bucket/notes/7.json` |
| The share list on a note | A **resource policy**, such as an S3 bucket policy |
| No role means no access | Everything is denied unless a policy allows it |

### 404 or 403?

- Someone with **no role** gets `404 Not Found`, as before. The API doesn’t reveal that the note exists.
- Someone who can read a note but not edit it gets `403 Forbidden`. They already know it exists, so an honest answer is more helpful.

### Finding notes that aren’t yours

A note’s key starts with its owner’s ID: `notes/<ownerId>/<noteId>.json`. When Bob asks for a note that Ada shared with him, he knows only the note’s ID. So sharing writes two things:

- **The share list**, inside the note itself. It decides who may do what, and it is the only thing the permission check trusts.
- **A pointer**, at `shared/<bobId>/<noteId>.json`, which holds only the owner’s ID. It helps Bob’s requests find the note, and lists what was shared with him.

Because the pointer grants nothing, a leftover one is harmless. That decides the order of the writes: when sharing, the pointer goes first; when unsharing, the share list goes first. If the API stops halfway, nobody has access they shouldn’t have.

### Lost updates

Until now, only a note’s owner changed it. Now two people can, at the same time:

1. Bob’s edit reads the note, including the share list that says Bob may edit.
2. Ada removes Bob from the share list, and saves.
3. Bob’s edit saves the whole note, with the **old** share list. Bob has access again.

This is a **lost update**, and here it is a security hole. The fix is another conditional write. Each object has an **ETag**, a fingerprint of its content. `If-Match: <etag>` means “save only if it is still the version I read”. If it isn’t, the API reads the note again, **checks the permission again**, and retries. This is called **optimistic concurrency**: it hopes for the best, and starts over when it was wrong.

## Steps

All paths are relative to `notes-aws/`. Start from your finished, tagged Stage 6.

### Step 1: Write the permission rules

Replace `api/src/notes/note.model.ts`. `shares` is optional, because notes saved before this stage don’t have it.

```typescript
export type Permission = 'read' | 'edit';

export interface Share {
  userId: string;
  permission: Permission;
}

export interface Note {
  id: string;
  ownerId: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt?: string;
  shares?: Share[];
}
```

Create `api/src/notes/note-permissions.ts`. All the rules are in one table, so you can read them at a glance and change them in one place.

```typescript
import type { Note, Permission } from './note.model.js';

export type Role = 'owner' | Permission;
export type Action = 'read' | 'edit' | 'delete' | 'share';

const ALLOWED: Record<Role, Action[]> = {
  owner: ['read', 'edit', 'delete', 'share'],
  edit: ['read', 'edit'],
  read: ['read'],
};

/** What this user is to this note, or null when they have no access. */
export function roleOf(userId: string, note: Note): Role | null {
  if (note.ownerId === userId) {
    return 'owner';
  }
  return note.shares?.find((share) => share.userId === userId)?.permission ?? null;
}

/** May this user do this to this note? No role means no. */
export function can(userId: string, action: Action, note: Note): boolean {
  const role = roleOf(userId, note);
  return role !== null && ALLOWED[role].includes(action);
}
```

### Step 2: Update objects safely

In `api/src/storage/storage.service.ts`, add this method after `putIfAbsent`:

```typescript
  /**
   * Reads an object, changes it, and saves it only if nobody else changed it in between.
   * Otherwise it starts again with the new version, so change() may run more than once.
   * Null when the key doesn't exist.
   */
  async update<T>(key: string, change: (current: T) => T): Promise<T | null> {
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const { Body, ETag } = await this.s3.send(
          new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        );
        const next = change(JSON.parse(await Body!.transformToString()) as T);
        await this.s3.send(
          new PutObjectCommand({ ...this.jsonObject(key, next), IfMatch: ETag }),
        );
        return next;
      } catch (error) {
        if (error instanceof NoSuchKey) {
          return null;
        }
        if (!isConflict(error)) {
          throw error;
        }
      }
    }
    throw new ConflictException('This is being changed by others right now. Try again.');
  }
```

Add `ConflictException` to the import from `@nestjs/common` at the top of the file:

```typescript
import { ConflictException, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
```

### Step 3: Find users by email

People share with an email address, not a user ID. In `api/src/users/users.service.ts`, add this method after `findById`:

```typescript
  async findByEmail(email: string): Promise<User | null> {
    const stored = await this.findStored(normalize(email));
    return stored && toUser(stored);
  }
```

### Step 4: Announce edits

Add the new event type to `packages/events/index.d.ts`. Its `userId` is always the note’s owner, even when someone else edits, so that all events about one note share a key and stay in order.

Replace `packages/events/index.d.ts`:

```typescript
/** Sent to the "note-events" topic, with the owner's ID as the key. */
export interface NoteEvent {
  type: 'note.created' | 'note.updated' | 'note.deleted';
  /** The note's owner, who isn't always the one who made the change. */
  userId: string;
  noteId: string;
  /** When it happened, as an ISO date. */
  at: string;
}
```

The stats consumer needs no change. It ignores types it doesn’t know, as you planned in Stage 6.

### Step 5: Put the rules to work

Create `api/src/notes/dto/share-note.dto.ts`:

```typescript
import { IsEmail, IsIn } from 'class-validator';
import type { Permission } from '../note.model.js';

export class ShareNoteDto {
  @IsEmail()
  email!: string;

  @IsIn(['read', 'edit'])
  permission!: Permission;
}
```

Replace `api/src/notes/notes.service.ts`. Every method that works on one existing note starts with `load()`, which finds the note and checks the permission.

```typescript
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { EventsService } from '../events/events.service.js';
import { CacheService } from '../redis/cache.service.js';
import { StorageService } from '../storage/storage.service.js';
import { UsersService } from '../users/users.service.js';
import { CreateNoteDto } from './dto/create-note.dto.js';
import { ShareNoteDto } from './dto/share-note.dto.js';
import { can, roleOf, type Action, type Role } from './note-permissions.js';
import type { Note } from './note.model.js';

/** A note as one user sees it. Only the owner sees who else has access. */
export type NoteView = Note & { role: Role | null };

@Injectable()
export class NotesService {
  constructor(
    private readonly storage: StorageService,
    private readonly cache: CacheService,
    private readonly events: EventsService,
    private readonly usersService: UsersService,
  ) {}

  /** The user's own notes, oldest first. */
  findAll(ownerId: string): Promise<Note[]> {
    return this.cache.getOrLoad(listKey(ownerId), async () => {
      const keys = await this.storage.list(`notes/${ownerId}/`);
      return this.loadAll(keys);
    });
  }

  /** Notes that others shared with this user, oldest first. */
  async findShared(userId: string): Promise<NoteView[]> {
    const pointers = await this.storage.list(`shared/${userId}/`);
    const keys = await Promise.all(
      pointers.map(async (pointer) => {
        const target = await this.storage.get<{ ownerId: string }>(pointer);
        const noteId = pointer.split('/').at(-1)!.replace('.json', '');
        return target && noteKey(target.ownerId, noteId);
      }),
    );
    const notes = await this.loadAll(keys.filter((key) => key !== null));
    // A pointer grants nothing: the note itself decides.
    return notes.filter((note) => can(userId, 'read', note)).map((note) => view(userId, note));
  }

  async findOne(userId: string, id: string): Promise<NoteView> {
    return view(userId, await this.load(userId, 'read', id));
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
    this.events.publish({ type: 'note.created', userId: ownerId, noteId: note.id });
    return note;
  }

  async update(userId: string, id: string, dto: CreateNoteDto): Promise<NoteView> {
    const updated = await this.change(userId, 'edit', id, (note) => ({
      ...note,
      title: dto.title,
      content: dto.content,
      updatedAt: new Date().toISOString(),
    }));
    this.events.publish({ type: 'note.updated', userId: updated.ownerId, noteId: id });
    return view(userId, updated);
  }

  async remove(userId: string, id: string): Promise<void> {
    const note = await this.load(userId, 'delete', id);
    await this.storage.delete(noteKey(note.ownerId, id));
    await this.cache.invalidate(listKey(note.ownerId));
    for (const share of note.shares ?? []) {
      await this.storage.delete(pointerKey(share.userId, id));
    }
    this.events.publish({ type: 'note.deleted', userId: note.ownerId, noteId: id });
  }

  /** Shares a note, or changes the permission of someone who has it already. */
  async share(userId: string, id: string, dto: ShareNoteDto): Promise<NoteView> {
    const note = await this.load(userId, 'share', id);
    const target = await this.usersService.findByEmail(dto.email);
    if (!target) {
      throw new NotFoundException('No user with that email');
    }
    if (target.id === note.ownerId) {
      throw new BadRequestException('The owner already has full access');
    }
    // The pointer first: on its own it grants nothing.
    await this.storage.put(pointerKey(target.id, id), { ownerId: note.ownerId });
    const updated = await this.change(userId, 'share', id, (current) => ({
      ...current,
      shares: [
        ...withoutUser(current, target.id),
        { userId: target.id, permission: dto.permission },
      ],
    }));
    return view(userId, updated);
  }

  async unshare(userId: string, id: string, targetId: string): Promise<void> {
    // The share list first: that is what takes the access away.
    await this.change(userId, 'share', id, (current) => ({
      ...current,
      shares: withoutUser(current, targetId),
    }));
    await this.storage.delete(pointerKey(targetId, id));
  }

  /** The note, if this user may do this to it. The only way to reach an existing note. */
  private async load(userId: string, action: Action, id: string): Promise<Note> {
    const note =
      (await this.storage.get<Note>(noteKey(userId, id))) ?? (await this.loadShared(userId, id));
    if (!note) {
      throw new NotFoundException(`Note ${id} not found`);
    }
    check(userId, action, note);
    return note;
  }

  private async loadShared(userId: string, id: string): Promise<Note | null> {
    const pointer = await this.storage.get<{ ownerId: string }>(pointerKey(userId, id));
    return pointer && this.storage.get<Note>(noteKey(pointer.ownerId, id));
  }

  /** Changes a note, checking the permission again on the exact version being replaced. */
  private async change(
    userId: string,
    action: Action,
    id: string,
    apply: (note: Note) => Note,
  ): Promise<Note> {
    const { ownerId } = await this.load(userId, action, id);
    const updated = await this.storage.update<Note>(noteKey(ownerId, id), (current) => {
      check(userId, action, current);
      return apply(current);
    });
    if (!updated) {
      throw new NotFoundException(`Note ${id} not found`);
    }
    await this.cache.invalidate(listKey(ownerId));
    return updated;
  }

  private async loadAll(keys: string[]): Promise<Note[]> {
    const notes = await Promise.all(keys.map((key) => this.storage.get<Note>(key)));
    return notes
      .filter((note) => note !== null) // deleted between the list and the get
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

/** 404 for people who may not know the note exists, 403 for people who can see it. */
function check(userId: string, action: Action, note: Note): void {
  if (!can(userId, 'read', note)) {
    throw new NotFoundException(`Note ${note.id} not found`);
  }
  if (!can(userId, action, note)) {
    throw new ForbiddenException(`You may not ${action} this note`);
  }
}

function view(userId: string, { shares, ...note }: Note): NoteView {
  const role = roleOf(userId, { ...note, shares });
  return role === 'owner' ? { ...note, role, shares: shares ?? [] } : { ...note, role };
}

const withoutUser = (note: Note, userId: string) =>
  (note.shares ?? []).filter((share) => share.userId !== userId);

const noteKey = (ownerId: string, id: string) => `notes/${ownerId}/${id}.json`;
const pointerKey = (userId: string, id: string) => `shared/${userId}/${id}.json`;
const listKey = (ownerId: string) => `notes:${ownerId}`;
```

`change()` checks twice on purpose. The check in `load()` gives a quick, clear error in the normal case. The one inside `storage.update()` closes the gap from the Concepts section, because it looks at the very version that is about to be replaced.

Replace `api/src/notes/notes.controller.ts`. `shared` must come before `:id`, because Nest uses the first route that matches, and would otherwise treat “shared” as a note ID.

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
  Put,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { CreateNoteDto } from './dto/create-note.dto.js';
import { ShareNoteDto } from './dto/share-note.dto.js';
import { NotesService } from './notes.service.js';

@Controller('notes')
export class NotesController {
  constructor(private readonly notesService: NotesService) {}

  @Get()
  findAll(@CurrentUser('id') userId: string) {
    return this.notesService.findAll(userId);
  }

  @Get('shared')
  findShared(@CurrentUser('id') userId: string) {
    return this.notesService.findShared(userId);
  }

  @Get(':id')
  findOne(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.notesService.findOne(userId, id);
  }

  @Post()
  create(@CurrentUser('id') userId: string, @Body() dto: CreateNoteDto) {
    return this.notesService.create(userId, dto);
  }

  @Put(':id')
  update(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateNoteDto,
  ) {
    return this.notesService.update(userId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser('id') userId: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.notesService.remove(userId, id);
  }

  @Put(':id/shares')
  share(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ShareNoteDto,
  ) {
    return this.notesService.share(userId, id, dto);
  }

  @Delete(':id/shares/:targetId')
  @HttpCode(204)
  async unshare(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('targetId', ParseUUIDPipe) targetId: string,
  ) {
    await this.notesService.unshare(userId, id, targetId);
  }
}
```

Replace `api/src/notes/notes.module.ts`, which now needs the users module too:

```typescript
import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { UsersModule } from '../users/users.module.js';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';

@Module({
  imports: [StorageModule, RedisModule, EventsModule, UsersModule],
  controllers: [NotesController],
  providers: [NotesService],
})
export class NotesModule {}
```

### Step 6: Run it and save your work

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

Run these in Git Bash or WSL on Windows. The script signs up new users each time, so you can repeat it.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
RUN=$(date +%s)
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
signup() { curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d "{\"email\":\"$1-$RUN@example.com\",\"password\":\"correct horse battery\"}" | field accessToken; }
# call <token> <method> <path> [body]: prints the status code and the response
call() { curl -s -w "\n%{http_code}\n" -X $2 $API$3 -H "Authorization: Bearer $1" -H "$JSON" \
  ${4:+-d "$4"} | tac | paste -sd " "; }

ADA=$(signup ada); BOB=$(signup bob); CARA=$(signup cara)
BOB_ID=$(curl -s $API/me -H "Authorization: Bearer $BOB" | field id)
ID=$(curl -s -X POST $API/notes -H "Authorization: Bearer $ADA" -H "$JSON" \
  -d '{"title":"Plan","content":"v1"}' | field id)

# 1. Before sharing, Bob can't see the note
call $BOB GET /notes/$ID

# 2. Ada shares it as read-only: Bob can read, but not edit
call $ADA PUT /notes/$ID/shares "{\"email\":\"bob-$RUN@example.com\",\"permission\":\"read\"}"
call $BOB GET /notes/$ID
call $BOB GET /notes/shared
call $BOB PUT /notes/$ID '{"title":"Plan","content":"changed by Bob"}'

# 3. Ada lets him edit. He still can't delete it, or share it with Cara
call $ADA PUT /notes/$ID/shares "{\"email\":\"bob-$RUN@example.com\",\"permission\":\"edit\"}"
call $BOB PUT /notes/$ID '{"title":"Plan","content":"changed by Bob"}'
call $BOB DELETE /notes/$ID
call $BOB PUT /notes/$ID/shares "{\"email\":\"cara-$RUN@example.com\",\"permission\":\"read\"}"

# 4. Ada sees Bob's change in her list at once
call $ADA GET /notes

# 5. Cara has no access at all
call $CARA GET /notes/$ID
call $CARA PUT /notes/$ID '{"title":"x","content":"x"}'

# 6. Ada takes Bob's access away
call $ADA DELETE /notes/$ID/shares/$BOB_ID
call $BOB GET /notes/$ID
call $BOB GET /notes/shared

# 7. Share with five people at the same moment: nobody gets lost
for n in p1 p2 p3 p4 p5; do signup $n >/dev/null; done
for n in p1 p2 p3 p4 p5; do
  call $ADA PUT /notes/$ID/shares "{\"email\":\"$n-$RUN@example.com\",\"permission\":\"read\"}" >/dev/null &
done; wait
curl -s $API/notes/$ID -H "Authorization: Bearer $ADA" | field shares.length
```

You are done with Stage 7 when every item below is true:

- [ ] Before sharing, Bob gets `404`
- [ ] With `read`, Bob gets `200` for the note, and `403` when he edits it
- [ ] Bob’s view shows `"role":"read"` and no `shares`, while Ada’s shows the share list
- [ ] With `edit`, Bob’s change succeeds, but deleting and sharing both return `403`
- [ ] Ada’s list shows Bob’s text straight away
- [ ] Cara gets `404` for everything, never `403`
- [ ] After Ada removes him, Bob gets `404` and an empty list
- [ ] The last command prints `5`
- [ ] Your work is committed and tagged `stage-7`

## Break it on purpose

1. **Lose an update.** In `update()` in `storage.service.ts`, add a pause just before the `PutObjectCommand` is sent: `await new Promise((r) => setTimeout(r, 500));`. Rebuild and run the Checkpoint: it is slower, but still prints `5`, because `If-Match` catches every clash. Now also remove `IfMatch: ETag`, rebuild, and run it again. The last number drops below 5, because the shares overwrote each other. As in Stage 3, the pause doesn’t cause the bug, it only makes it easy to see. Revert both changes.
2. **Trust the pointer.** In `findShared`, remove the `.filter(...)` that calls `can`. Then create a leftover pointer by hand, as if the API had stopped halfway: share a note with Bob, and in `unshare` comment out the line that deletes the pointer. After unsharing, Bob’s list still shows the note. This is why permissions are checked against the note and never against the pointer. Revert both changes.
3. **Forget the rule for one action.** Add `'delete'` to the `edit` row in `note-permissions.ts`, rebuild, and let Bob delete a shared note. One word in a table was the whole difference. IAM policies are like that too, so read them slowly.
4. **Edit at the same time.** Let Ada and Bob both load the note, then both save different text. The last one wins, and the other’s text is gone. `If-Match` protects the share list here, but not people from each other: the API can’t know which version each of them was looking at. How would you fix that? (Hint: send the ETag to the client, and have it send it back when saving.)

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `GET /notes/shared` returns `400 Validation failed (uuid is expected)` | The `:id` route comes before `shared` | Move `@Get('shared')` up in the controller |
| `404 No user with that email` | They haven’t signed up, or the address has a typo | Sign them up first |
| `Nest can't resolve dependencies of the NotesService` | `UsersModule` is missing from `NotesModule` | Recheck the end of Step 5 |
| Bob can read the note but it isn’t in `/notes/shared` | The pointer wasn’t written | Recheck `share()`, which writes it before changing the note |
| Changes by Bob show up late in Ada’s list | The wrong user’s cache is cleared | `change()` must invalidate the **owner’s** list, not the caller’s |
| `'note.updated' is not assignable` during the build | `packages/events/index.d.ts` still has the Stage 6 version | Recheck Step 4 |

Sharing has a side effect worth knowing: `No user with that email` tells people who has an account here. Sign-up already reveals the same thing with its `409`. An app that must keep this secret would answer “invitation sent” either way, and tell the other person by email.

When this stage works, move on to [Stage 8](stage-8-migrate-to-aws.md).

---

[Back to the overview](README.md)
