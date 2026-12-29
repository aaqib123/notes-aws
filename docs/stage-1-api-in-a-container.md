# Stage 1: Notes API and Postgres in containers

## Goal

By the end of this stage you have a NestJS API that creates, lists, reads, updates and deletes notes. It keeps them in a PostgreSQL database, and one command starts everything in Docker containers: `docker compose up`.

You build it in three moves. First the whole API in one file, with notes in memory. Then the notes move into Postgres, because losing them on every restart gets old quickly. Then the API moves into a container next to its database. Expect this stage to take four to six hours.

This Postgres stays with you for the whole guide. Stage 2 adds users to it, and on AWS in Stage 8 it becomes **Amazon RDS**, a Postgres server that AWS runs for you.

### Read alongside

This stage follows the first two sections of the official [NestJS REST API tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication), “Start with one file” and “Store notes in PostgreSQL”, with nearly the same code. Stop before “Sign users in with JWTs”, which is Stage 2. The tutorial explains the Nest side in more depth. This lesson adds the database basics it assumes you know, and the Docker work it leaves out.

## Concepts

### NestJS through Angular eyes

NestJS borrows Angular’s structure almost exactly, so most of it will feel familiar:

| NestJS | Closest Angular idea | What it does |
| --- | --- | --- |
| Module (`@Module`) | NgModule | Groups related controllers and services |
| Controller (`@Controller`) | A component’s template bindings, but for HTTP | Maps URLs like `GET /notes` to methods |
| Service (`@Injectable`) | Service (`@Injectable`) | Holds the logic and data, injected into controllers |
| Zod schema | A typed reactive form with validators | Describes and validates what a client sends |
| Pipe | Pipe | Transforms or validates input before it reaches your code |

Dependency injection works the same way: declare a service in a constructor and Nest supplies it.

### Never trust the request

TypeScript types disappear when the code is compiled. A parameter typed as `CreateNoteDto` can still receive anything at all, because the client decides what to send. Something has to check it while the app runs.

A **schema** is that check, written as a value your code can use. This guide uses [Zod](https://zod.dev/). You write the schema once, and get both the runtime check and the TypeScript type from it, so the two cannot drift apart.

### Tables, SQL and an ORM

A **relational database** such as PostgreSQL keeps data in tables. Each row is one note, each column is one field, and every column has a type. The **primary key**, here `id`, identifies each row.

You talk to it in **SQL**. The four statements behind this API are `INSERT`, `SELECT`, `UPDATE` and `DELETE`. The database also enforces rules of its own. For example, a `NOT NULL` column refuses an empty value, even if your code has a bug.

This guide writes queries with **Drizzle**, an ORM that keeps close to SQL. `db.select().from(notes).where(eq(notes.id, id))` becomes `SELECT ... FROM notes WHERE id = $1`. TypeScript checks the column names, and the value travels separately from the SQL text, so a note’s contents can never be run as a command.

### Migrations

Your code expects certain tables and columns, and the database has to match. A **migration** is a file of SQL that moves the database from one version to the next. Migrations are committed to git with the code, and the database remembers which ones it has already run. That is how your laptop, a teammate’s laptop and a server on AWS all end up with the same tables.

The order matters: **run the migration first, then start the code that needs it.** You will see this rule again on AWS.

### Images, containers and Compose

A **Dockerfile** is a recipe that lists everything your app needs: the Node version, your dependencies, your compiled code and the command that starts it.

An **image** is what Docker builds from that recipe. It is a frozen, shareable package of your app. A **container** is a running copy of an image. You can start many containers from one image, which is exactly what Stage 4 does.

**Docker Compose** describes several containers in one `docker-compose.yml` file and starts them together.

Two rules explain most Docker surprises:

- **Containers are disposable.** Anything written inside one is lost when it is removed. A **volume** is storage that Docker keeps outside the container, so the database puts its files there.
- **`localhost` means “this container”.** Compose puts the containers on a private network where each service is reachable by its name. From your laptop the database is at `localhost:5432`. From the API’s container it is at `db:5432`.

## Steps

**Already have an `api/` folder with Postgres working?** Then you have done most of this. Do Step 5. From Step 6, do the `.env` file and the two scripts. Skip Steps 7 and 8, and carry on from Step 9.

The commands work in any terminal unless a step says otherwise.

### Step 1: Clone your repository

This guide builds everything in your monorepo: each service gets its own top-level folder, starting with `api/` today. The [overview](README.md#repository-layout) shows the full layout.

```bash
git clone https://github.com/aaqib123/notes-aws.git
cd notes-aws
```

Create a `.gitignore` in `notes-aws/`, if the repo does not have one yet:

```
node_modules/
dist/
.env
```

### Step 2: Generate the NestJS app

From inside `notes-aws/`, generate the API with the Nest CLI. `--minimal` creates an app whose code is a single file, `src/main.ts`:

```bash
npx @nestjs/cli new api --minimal --package-manager npm --skip-git
cd api
```

Swap a few packages. This guide uses Nest’s own Node adapter instead of Express, and Zod for validation. It also removes NestJS Observe, a hosted monitoring service that new projects include and this guide doesn’t use.

```bash
npm install @nestjs/platform-node zod
npm uninstall @nestjs/platform-express @types/express @nestjs/observe
```

The project is an ES module project (look for `"type": "module"` in `api/package.json`). In ES modules, every import of one of your own files needs its file ending, and this guide always writes `.js`, even though the file you wrote is `.ts`: `import { NotesService } from './notes.service.js'`. TypeScript resolves it to the `.ts` file while compiling, and Node finds the compiled `.js` file when the app runs.

### Step 3: Write the API in one file

Replace `api/src/main.ts`. Read it from top to bottom: schemas, then the service, then the controller, then the module that ties them together.

```typescript
import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { APP_PIPE, NestFactory } from '@nestjs/core';
import { NodeAdapter } from '@nestjs/platform-node';
import { z } from 'zod';

const title = z.string().trim().min(1).max(200);
const body = z.string().max(10_000);

const createNoteSchema = z.object({ title, body: body.default('') });
type CreateNoteDto = z.infer<typeof createNoteSchema>;

const updateNoteSchema = z.object({ title, body }).partial();
type UpdateNoteDto = z.infer<typeof updateNoteSchema>;

interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
class NotesService {
  private readonly notes = new Map<string, Note>();

  findAll(): Note[] {
    return [...this.notes.values()];
  }

  findOne(id: string): Note {
    const note = this.notes.get(id);
    if (!note) {
      throw new NotFoundException('Note not found');
    }
    return note;
  }

  create(dto: CreateNoteDto): Note {
    const now = new Date();
    const note: Note = { id: randomUUID(), ...dto, createdAt: now, updatedAt: now };
    this.notes.set(note.id, note);
    return note;
  }

  update(id: string, dto: UpdateNoteDto): Note {
    const note = this.findOne(id);
    Object.assign(note, dto, { updatedAt: new Date() });
    return note;
  }

  remove(id: string): void {
    if (!this.notes.delete(id)) {
      throw new NotFoundException('Note not found');
    }
  }
}

const noteId = { schema: z.uuid() };

@Controller('notes')
class NotesController {
  constructor(private readonly notesService: NotesService) {}

  @Get()
  findAll() {
    return this.notesService.findAll();
  }

  @Get(':id')
  findOne(@Param('id', noteId) id: string) {
    return this.notesService.findOne(id);
  }

  @Post()
  create(@Body({ schema: createNoteSchema }) dto: CreateNoteDto) {
    return this.notesService.create(dto);
  }

  @Patch(':id')
  update(@Param('id', noteId) id: string, @Body({ schema: updateNoteSchema }) dto: UpdateNoteDto) {
    return this.notesService.update(id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id', noteId) id: string) {
    this.notesService.remove(id);
  }
}

@Module({
  controllers: [NotesController],
  providers: [NotesService, { provide: APP_PIPE, useClass: StandardSchemaValidationPipe }],
})
class AppModule {}

const app = await NestFactory.create(AppModule, new NodeAdapter());
await app.listen(process.env.PORT ?? 3000);
```

Three things to notice:

- `StandardSchemaValidationPipe` runs before every handler. It checks each parameter that has a `schema`, answers 400 if the check fails, and passes the cleaned-up value on. A title arrives already trimmed, and a missing `body` arrives as an empty string.
- `z.infer` turns the schema into the TypeScript type, so there is no second definition to keep in step.
- `updateNoteSchema` is not `createNoteSchema.partial()`. That version would keep the default for `body`, so renaming a note would also wipe its text.

### Step 4: Try it, then lose everything

```bash
npm run start:dev
```

In a second terminal, create a note and list your notes. The `curl` commands in this guide use bash syntax; on Windows, run them in Git Bash or WSL, or send the same requests from Postman.

```bash
curl -X POST http://localhost:3000/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"First note","body":"Kept in memory"}'
curl http://localhost:3000/notes
```

Now stop the server with Ctrl+C, start it again, and list the notes once more. You get `[]`. The notes lived in the memory of a process that no longer exists. Stop the server again and give them somewhere better to live.

### Step 5: Run Postgres in Docker

Create `docker-compose.yml` in the project root, `notes-aws/`:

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

volumes:
  db-data:
```

- `ports` maps a port on your laptop (left) to a port in the container (right). The `127.0.0.1` in front means only your own laptop can connect, not everyone on the same Wi-Fi.
- `volumes` keeps the database’s files in a volume called `db-data`, so they outlive the container.
- `healthcheck` asks Postgres every five seconds whether it accepts connections. Step 11 uses the answer.
- The password is in plain sight because this database only holds practice data on your laptop. On AWS it goes into a secret store.

Start it from `notes-aws/`, and wait until it is healthy:

```bash
docker compose up -d --wait db
```

### Step 6: Add the database packages and settings

Inside `api/`, install Drizzle, the Postgres driver and Nest’s configuration module. `drizzle-kit` is the command-line tool that writes and runs migrations.

```bash
npm install @nestjs/config @nestjs/drizzle drizzle-orm@rc pg
npm install --save-dev drizzle-kit@rc @types/pg
```

`@rc` means release candidate: the next major version of Drizzle, almost finished, which is the one the NestJS tutorial uses. Your `package-lock.json` records the exact versions you got, so commit it, and everyone who installs from it gets the same ones.

Add two scripts to `package.json`:

```bash
npm pkg set scripts.db:generate="drizzle-kit generate" scripts.db:migrate="drizzle-kit migrate"
```

Create `api/.env`. Git ignores this file, because settings like these differ on every machine and often contain secrets.

```
DATABASE_URL=postgres://notes:notes@localhost:5432/notes
```

The URL reads as `postgres://user:password@host:port/database`.

Create `api/src/config.ts`. It is a schema again, this time for the app’s own settings:

```typescript
import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.url(),
});

export type Env = z.infer<typeof envSchema>;
```

With this, a missing or misspelled setting stops the app when it starts, with a message that names the setting. Without it, you would find out when the first user hits an error.

### Step 7: Describe the table and create it

Create `api/src/database/schemas.ts`:

```typescript
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const notes = pgTable('notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

export type Note = typeof notes.$inferSelect;
```

The database now creates the ID and the timestamps itself, and the `Note` type comes from the table.

Create `api/drizzle.config.ts`, next to `package.json`, so `drizzle-kit` knows where to look. It reads `DATABASE_URL` from your `.env` file.

```typescript
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/database/schemas.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
```

Write the first migration, look at it, then run it:

```bash
npm run db:generate -- --name=notes
npm run db:migrate
```

Open the new `migration.sql` file under `api/drizzle/`. It is one plain `CREATE TABLE` statement. Always read a migration before you run it: on a real database, a wrong one can delete data.

Now look at the table from inside Postgres. Run this from `notes-aws/`:

```bash
docker compose exec db psql -U notes -d notes -c "\d notes"
```

### Step 8: Split the file and use the database

One file has done its job. Each part now moves to a file of its own, and the service talks to Postgres instead of a `Map`.

Create `api/src/notes/notes.schemas.ts`. The list gets a page size and a starting point, with a maximum, so no request can ask for a million notes at once.

```typescript
import { z } from 'zod';

const title = z.string().trim().min(1).max(200);
const body = z.string().max(10_000);

export const createNoteSchema = z.object({ title, body: body.default('') });
export type CreateNoteDto = z.infer<typeof createNoteSchema>;

// Every field optional, none nullable: a null title is a 400.
// Not createNoteSchema.partial(): the default would reset `body` on every update.
export const updateNoteSchema = z.object({ title, body }).partial();
export type UpdateNoteDto = z.infer<typeof updateNoteSchema>;

export const listNotesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListNotesQuery = z.infer<typeof listNotesQuerySchema>;
```

Create `api/src/notes/notes.service.ts`:

```typescript
import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { desc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { notes, type Note } from '../database/schemas.js';
import type { CreateNoteDto, ListNotesQuery, UpdateNoteDto } from './notes.schemas.js';

@Injectable()
export class NotesService {
  constructor(@InjectDrizzle() private readonly db: NodePgDatabase) {}

  findAll({ limit, offset }: ListNotesQuery): Promise<Note[]> {
    return this.db
      .select()
      .from(notes)
      .orderBy(desc(notes.createdAt), desc(notes.id))
      .limit(limit)
      .offset(offset);
  }

  async findOne(id: string): Promise<Note> {
    const [note] = await this.db.select().from(notes).where(eq(notes.id, id));
    return note ?? notFound();
  }

  async create(dto: CreateNoteDto): Promise<Note> {
    const [note] = await this.db.insert(notes).values(dto).returning();
    return note;
  }

  async update(id: string, dto: UpdateNoteDto): Promise<Note> {
    // One statement, no read before the write: a concurrent DELETE can't be undone.
    const [note] = await this.db
      .update(notes)
      .set({ ...dto, updatedAt: new Date() })
      .where(eq(notes.id, id))
      .returning();
    return note ?? notFound();
  }

  async remove(id: string): Promise<void> {
    const deleted = await this.db.delete(notes).where(eq(notes.id, id)).returning({ id: notes.id });
    if (deleted.length === 0) {
      notFound();
    }
  }
}

function notFound(): never {
  throw new NotFoundException('Note not found');
}
```

`update()` and `remove()` don’t check first whether the note exists. They run one statement and see whether it changed a row. Checking first would leave a gap between the check and the write, where another request could delete the note.

Create `api/src/notes/notes.controller.ts`. It is the controller you already had, plus the query parameters for the list:

```typescript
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
  findAll(@Query({ schema: listNotesQuerySchema }) query: ListNotesQuery) {
    return this.notesService.findAll(query);
  }

  @Get(':id')
  findOne(@Param('id', noteId) id: string) {
    return this.notesService.findOne(id);
  }

  @Post()
  create(@Body({ schema: createNoteSchema }) dto: CreateNoteDto) {
    return this.notesService.create(dto);
  }

  @Patch(':id')
  update(@Param('id', noteId) id: string, @Body({ schema: updateNoteSchema }) dto: UpdateNoteDto) {
    return this.notesService.update(id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id', noteId) id: string) {
    return this.notesService.remove(id);
  }
}
```

Create `api/src/notes/notes.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';

@Module({
  controllers: [NotesController],
  providers: [NotesService],
})
export class NotesModule {}
```

Create `api/src/app.module.ts`. It loads the settings, opens the database connection and registers the validation pipe:

```typescript
import { Module, StandardSchemaValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_PIPE } from '@nestjs/core';
import { DrizzleModule } from '@nestjs/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import { envSchema, type Env } from './config.js';
import { NotesModule } from './notes/notes.module.js';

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
    NotesModule,
  ],
  providers: [{ provide: APP_PIPE, useClass: StandardSchemaValidationPipe }],
})
export class AppModule {}
```

`DrizzleModule` opens a **connection pool**: a small set of database connections that requests borrow and give back, because opening a new one for every request would be slow.

Finally, replace `api/src/main.ts`, which now only starts the app:

```typescript
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NodeAdapter, type NestNodeApplication } from '@nestjs/platform-node';
import { AppModule } from './app.module.js';
import type { Env } from './config.js';

const app = await NestFactory.create<NestNodeApplication>(AppModule, new NodeAdapter());
app.enableShutdownHooks();

const config = app.get<ConfigService<Env, true>>(ConfigService);
await app.listen(config.get('PORT', { infer: true }));
```

`enableShutdownHooks()` matters as soon as you use containers. Docker stops a container by sending it a `SIGTERM` signal, and this makes the app finish cleanly and close its database connections.

Run `npm run start:dev` and repeat the experiment from Step 4: create a note, restart the server, list the notes. This time the note is still there.

### Step 9: Add a health endpoint

Docker, nginx and the AWS load balancer all need a cheap way to ask “are you alive?”. Create `api/src/health.controller.ts`:

```typescript
import { Controller, Get } from '@nestjs/common';

@Controller('health')
export class HealthController {
  @Get()
  health() {
    return { status: 'ok' };
  }
}
```

Register it in `api/src/app.module.ts`. Add the import at the top:

```typescript
import { HealthController } from './health.controller.js';
```

and a `controllers` line to the `@Module` decorator, just above `providers`:

```typescript
  controllers: [HealthController],
```

It deliberately doesn’t check the database. This endpoint decides whether the API should be restarted, and restarting the API does not fix a broken database. Stage 4 adds a second endpoint that answers a different question: “can you serve requests right now?”

Stop `npm run start:dev` before you go on.

### Step 10: Write the Dockerfile

Create `api/Dockerfile`. It has two stages: the first compiles TypeScript with all dependencies, and the second copies only the compiled code and production dependencies into a smaller image.

```dockerfile
# Stage 1: build the app
FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Stage 2: run the app
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
```

Copying `package*.json` and running `npm ci` before copying the rest of the code lets Docker reuse the cached dependency layer when only your code changes, which makes rebuilds much faster. `USER node` runs the app as a non-root user, a good security habit.

Create `api/.dockerignore`. It keeps local build output out of the image, and more importantly your `.env` file: anyone who has an image can read every file in it.

```
node_modules
dist
.git
.env
```

### Step 11: Add the API to Compose

Replace `docker-compose.yml` in `notes-aws/`. The `db` service is unchanged, and two more join it:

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
    environment:
      - PORT=3000
      - DATABASE_URL=postgres://notes:notes@db:5432/notes
    depends_on:
      migrate:
        condition: service_completed_successfully
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]
      interval: 10s
      timeout: 3s
      retries: 3
    restart: unless-stopped

volumes:
  db-data:
```

- **`migrate` runs once and exits.** It uses the `build` stage of your Dockerfile, because `drizzle-kit` is a development dependency and the final image doesn’t have it. That is fine: the running API should not carry tools that can change its own tables.
- **`depends_on` puts them in order.** The database becomes healthy, then the migration finishes, then the API starts. This is the rule from the Concepts section, written down.
- **The host is `db`, not `localhost`.** Inside the API’s container, `localhost` is the API itself.

### Step 12: Build and run it

From `notes-aws/`:

```bash
docker compose up --build
```

The first build takes a minute or two. Watch the log: `db` starts, `migrate` exits with code 0, then `api` starts. Leave it running and use a second terminal for the Checkpoint.

When you are done, press Ctrl+C, then run `docker compose down` to remove the containers. Your notes stay in the volume for next time.

### Step 13: Save your work

Once the Checkpoint passes, from `notes-aws/`:

```bash
git add .
git commit -m "Stage 1: notes API and Postgres in containers"
git tag stage-1
git push origin main
git push origin stage-1
```

Check that `git status` never listed `.env`. The `api/drizzle/` folder does belong in git.

## Checkpoint

With `docker compose up` running, run these in a second terminal, from `notes-aws/`:

```bash
# 1. Health check
curl http://localhost:3000/health

# 2. Create a note (copy the "id" from the response)
curl -X POST http://localhost:3000/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"  First note  ","body":"Hello from Docker"}'

# 3. List the newest five notes
curl "http://localhost:3000/notes?limit=5"

# 4. Fetch one note (paste your id)
NOTE_ID=paste-your-id-here
curl http://localhost:3000/notes/$NOTE_ID

# 5. Rename it: the body stays as it was
curl -X PATCH http://localhost:3000/notes/$NOTE_ID \
  -H "Content-Type: application/json" \
  -d '{"title":"Renamed"}'

# 6. Send an invalid note (missing title)
curl -i -X POST http://localhost:3000/notes \
  -H "Content-Type: application/json" \
  -d '{"body":"no title"}'

# 7. See the same note in the database
docker compose exec db psql -U notes -d notes -c "SELECT id, title, body FROM notes"

# 8. Remove the containers, start again, and find the note still there
#    (curl may report an error or two while the API is starting)
docker compose down
docker compose up -d
curl --retry 10 --retry-all-errors --retry-delay 1 http://localhost:3000/notes/$NOTE_ID

# 9. Delete the note
curl -i -X DELETE http://localhost:3000/notes/$NOTE_ID

# 10. Check container health (give it ten seconds after starting)
docker compose ps -a
```

You are done with Stage 1 when every item below is true:

- [ ] `/health` returns `{"status":"ok"}`
- [ ] Creating a note returns it with an `id`, a `createdAt`, and the spaces around the title removed
- [ ] Renaming the note changes `title` and `updatedAt`, and keeps `body`
- [ ] The invalid note returns `400 Bad Request` with a message about `title`
- [ ] The note survives `docker compose down` followed by `docker compose up`
- [ ] Deleting returns `204 No Content`, and fetching it afterwards returns `404`
- [ ] `docker compose ps -a` shows `api` and `db` as `healthy`, and `migrate` as `Exited (0)`
- [ ] Your work is committed and tagged `stage-1`

## Break it on purpose

Each experiment takes a few minutes and shows something you will rely on later.

1. **Stop the database.** Run `docker compose stop db`, then call `/health` and `/notes`. The first still answers 200, the second 500. Run `docker compose start db` and list your notes again: the API reconnects by itself. Stage 4 teaches the load balancer about this in-between state.
2. **Really lose your data.** Create a note, then run `docker compose down -v` and `docker compose up -d`. The notes are gone, because `-v` also deletes the volume. On AWS, the backups that RDS keeps are what protects you from a mistake like this one.
3. **Attack your own database.** Create a note with the title `x'); DROP TABLE notes; --`, then list your notes. The attack is now just a strangely named note, because Drizzle sends values separately from the SQL.
4. **Forget the migration.** Add `pinned: boolean('pinned').notNull().default(false),` to the table in `schemas.ts`, with `boolean` in the import, and run `docker compose up -d --build`. Every request for notes now fails with a 500, and `docker compose logs api` says that column `pinned` does not exist: your code moved on and the database didn’t. Undo the change and rebuild.
5. **Send extra fields.** Create a note with an extra `"admin": true`. It is accepted, but the field is dropped, because a Zod object only passes on what it knows. Change `z.object` to `z.strictObject` in `createNoteSchema`, rebuild, and the same request gets a 400. Either is safe; strict is more helpful to a client that misspells a field.
6. **Misspell a setting.** Change `DATABASE_URL` to `DATABASE_UR` under `api` in `docker-compose.yml`, run `docker compose up -d`, then `docker compose logs api`. The app refuses to start and names the missing setting. Change it back.
7. **Look inside the container.** Run `docker compose exec api sh`, then `ls -a` and `whoami`. You see only `dist`, `node_modules` and the package files, no `.env`, and the user is `node`, not `root`. Type `exit` to leave.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `port is already allocated`, `ports are not available` or `EADDRINUSE` | Another program uses port 3000 or 5432. It may be `npm run start:dev`, a Postgres installed on your laptop, or the `notes-db` container from the NestJS tutorial | Stop it (`docker stop notes-db`), or change the left-hand port, for example `"127.0.0.1:5433:5432"`, and use the same port in `api/.env` |
| `Config validation error: DATABASE_URL` | `api/.env` is missing, or you started the app from another folder | Create the file (Step 6) and run npm commands from inside `api/` |
| `password authentication failed for user "notes"` | You are reaching a different Postgres, or you changed the password after the volume was created. Postgres only reads `POSTGRES_PASSWORD` the first time | Check the port, or start over with `docker compose down -v`, which deletes the notes |
| `relation "notes" does not exist` | The migration has not run on this database | Run `npm run db:migrate`, or `docker compose up` so that `migrate` runs |
| `ECONNREFUSED 127.0.0.1:5432` in the API’s container log | `DATABASE_URL` says `localhost` | Use `db` as the host in `docker-compose.yml` |
| Code changes do not show up in the container | The image was not rebuilt | Run `docker compose up --build` |
| `npm ci` fails during the Docker build with a message about the lock file | `package-lock.json` is missing or out of date | Run `npm install` in `api/` to refresh it, then rebuild |
| `npm ci` fails with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` or `E401` | A company laptop. Its network inspects encrypted traffic, or npm is set to use a private registry, and the container knows nothing about either | Build on a personal machine or network, or ask your IT team how they build Docker images |
| `Cannot find module './notes.service'` | An import of your own file is missing its `.js` ending | Write `'./notes.service.js'` (see Step 2) |
| The container keeps restarting | The app crashes on startup | Run `docker compose logs api` and read the first error |

When this stage works, move on to [Stage 2](stage-2-multiple-users.md). Check the note in the [overview](README.md#lessons) first: lessons that haven’t been updated for Postgres yet don’t match the code you wrote here.

---

[Back to the overview](README.md)
