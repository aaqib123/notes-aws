# Stage 1: Notes API in a container

## Goal

By the end of this stage you have a NestJS API that creates, lists, reads and deletes notes, running in a Docker container started with one command: `docker compose up`.

Notes live in memory for now, so they disappear when the container restarts. That is deliberate: Stage 3 fixes it, and seeing the problem first makes the fix meaningful. Expect this stage to take two to four hours.

### Read alongside

The first section of the official [NestJS REST API tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication), “Start with one file”, builds this same API. It validates with Zod schemas instead of DTO classes and runs on Nest’s Node adapter instead of Express. Read it after this stage and compare the two: both are valid ways to build the same thing.

## Concepts

### NestJS through Angular eyes

NestJS borrows Angular’s structure almost exactly, so most of it will feel familiar:

| NestJS | Closest Angular idea | What it does |
| --- | --- | --- |
| Module (`@Module`) | NgModule | Groups related controllers and services |
| Controller (`@Controller`) | A component’s template bindings, but for HTTP | Maps URLs like `GET /notes` to methods |
| Service (`@Injectable`) | Service (`@Injectable`) | Holds the logic and data, injected into controllers |
| DTO class with decorators | A typed reactive form with validators | Describes and validates the request body |
| Pipe | Pipe | Transforms or validates input before it reaches your code |

Dependency injection works the same way: declare a service in a constructor and Nest supplies it.

### Images, containers and Compose

A **Dockerfile** is a recipe that lists everything your app needs: the Node version, your dependencies, your compiled code and the command that starts it.

An **image** is what Docker builds from that recipe. It is a frozen, shareable package of your app. A **container** is a running copy of an image. You can start many containers from one image, which is exactly what Stage 4 does.

**Docker Compose** describes several containers in one `docker-compose.yml` file and starts them together. Today it holds one service; by Stage 6 it holds six.

Containers are disposable. Anything written inside one is lost when it is removed, which is why real data belongs in a database or storage service outside the container.

## Steps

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

From inside `notes-aws/`, generate the API with the Nest CLI:

```bash
npx @nestjs/cli new api --package-manager npm --skip-git
cd api
npm run start:dev
```

Open http://localhost:3000 in a browser. You should see `Hello World!`. Stop the server with Ctrl+C.

The project is an ES module project (look for `"type": "module"` in `api/package.json`). In ES modules, every import of one of your own files must end in `.js`, even though the file you wrote is `.ts`: write `import { NotesService } from './notes.service.js'`. TypeScript resolves it to the `.ts` file while compiling, and Node finds the compiled `.js` file at runtime. Every code sample in this guide already does this.

### Step 3: Remove the starter code

The generated hello-world files will be replaced. Inside `api/src/`, delete `app.service.ts` and `app.controller.spec.ts`. Also delete the `api/test/` folder, since its sample test expects the hello-world endpoint.

Replace `api/src/app.controller.ts` with a health endpoint. nginx and the AWS load balancer will call it in later stages to check the API is alive.

```typescript
import { Controller, Get } from '@nestjs/common';

@Controller()
export class AppController {
  @Get('health')
  health() {
    return { status: 'ok' };
  }
}
```

### Step 4: Generate the notes module

Still inside `api/`, generate a module, controller and service. The CLI wires them together and registers the module in `app.module.ts` for you.

```bash
npx nest g module notes
npx nest g controller notes --no-spec
npx nest g service notes --no-spec
```

Now make `api/src/app.module.ts` look like this. It removes the deleted `AppService`, and also the NestJS Observe monitoring module that new projects include, which needs a paid account to do anything. You can remove its package too with `npm uninstall @nestjs/observe`.

```typescript
import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { NotesModule } from './notes/notes.module.js';

@Module({
  imports: [NotesModule],
  controllers: [AppController],
})
export class AppModule {}
```

### Step 5: Define the note shape and validation

Install the validation libraries Nest uses:

```bash
npm install class-validator class-transformer
```

Create `api/src/notes/note.model.ts`, the shape of a stored note:

```typescript
export interface Note {
  id: string;
  title: string;
  content: string;
  createdAt: string;
}
```

Create `api/src/notes/dto/create-note.dto.ts`, which describes and validates what a client sends. Like Angular form validators, the decorators reject bad input before your code runs.

```typescript
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CreateNoteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title!: string;

  @IsString()
  @MaxLength(10000)
  content!: string;
}
```

### Step 6: Write the service

Replace `api/src/notes/notes.service.ts`. It keeps notes in an array in memory.

```typescript
import { Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CreateNoteDto } from './dto/create-note.dto.js';
import type { Note } from './note.model.js';

@Injectable()
export class NotesService {
  private readonly notes: Note[] = [];

  findAll(): Note[] {
    return this.notes;
  }

  findOne(id: string): Note {
    const note = this.notes.find((n) => n.id === id);
    if (!note) {
      throw new NotFoundException(`Note ${id} not found`);
    }
    return note;
  }

  create(dto: CreateNoteDto): Note {
    const note: Note = {
      id: randomUUID(),
      title: dto.title,
      content: dto.content,
      createdAt: new Date().toISOString(),
    };
    this.notes.push(note);
    return note;
  }

  remove(id: string): void {
    const index = this.notes.findIndex((n) => n.id === id);
    if (index === -1) {
      throw new NotFoundException(`Note ${id} not found`);
    }
    this.notes.splice(index, 1);
  }
}
```

### Step 7: Write the controller

Replace `api/src/notes/notes.controller.ts`. Each method maps one URL to a service call. `ParseUUIDPipe` rejects IDs that are not valid UUIDs with a 400 error.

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
import { CreateNoteDto } from './dto/create-note.dto.js';
import { NotesService } from './notes.service.js';

@Controller('notes')
export class NotesController {
  constructor(private readonly notesService: NotesService) {}

  @Get()
  findAll() {
    return this.notesService.findAll();
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.notesService.findOne(id);
  }

  @Post()
  create(@Body() dto: CreateNoteDto) {
    return this.notesService.create(dto);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id', ParseUUIDPipe) id: string) {
    this.notesService.remove(id);
  }
}
```

### Step 8: Turn on validation and configure the port

Replace `api/src/main.ts`. The global `ValidationPipe` makes the DTO decorators take effect: `whitelist` strips unknown fields and `forbidNonWhitelisted` rejects requests that include them. Reading the port from an environment variable lets Docker and AWS set it later.

```typescript
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
  );
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
```

Run `npm run start:dev` and try the commands in the Checkpoint section against http://localhost:3000 before containerizing. Fixing bugs is easier outside Docker.

### Step 9: Write the Dockerfile

Create `api/Dockerfile`. It uses two stages: the first compiles TypeScript with all dependencies, and the second copies only the compiled code and production dependencies into a smaller image.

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

Create `api/.dockerignore` so local build output and dependencies are not copied into the image:

```
node_modules
dist
.git
```

### Step 10: Write the Compose file

Create `docker-compose.yml` in the project root, `notes-aws/`:

```yaml
services:
  api:
    build: ./api
    ports:
      - "3000:3000"
    environment:
      - PORT=3000
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
      interval: 10s
      timeout: 3s
      retries: 3
    restart: unless-stopped
```

`ports` maps port 3000 on your laptop to port 3000 inside the container (laptop on the left, container on the right). The `healthcheck` calls your health endpoint every 10 seconds, so `docker compose ps` can show whether the API is healthy.

### Step 11: Build and run it

From `notes-aws/`, stop any `npm run start:dev` still running, then:

```bash
docker compose up --build
```

The first build takes a minute or two. Leave it running and use a second terminal for the Checkpoint. When you are done, press Ctrl+C, then run `docker compose down` to remove the container.

### Step 12: Save your work

Once the Checkpoint passes:

```bash
git add .
git commit -m "Stage 1: notes API in a container"
git tag stage-1
git push origin main
git push origin stage-1
```

## Checkpoint

With `docker compose up` running, run these in a second terminal. They use bash syntax; on Windows, run them in Git Bash or WSL, or send the same requests from Postman.

```bash
# 1. Health check
curl http://localhost:3000/health

# 2. Create a note (copy the "id" from the response)
curl -X POST http://localhost:3000/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"First note","content":"Hello from Docker"}'

# 3. List all notes
curl http://localhost:3000/notes

# 4. Fetch one note (paste your id)
NOTE_ID=paste-your-id-here
curl http://localhost:3000/notes/$NOTE_ID

# 5. Send an invalid note (missing title)
curl -i -X POST http://localhost:3000/notes \
  -H "Content-Type: application/json" \
  -d '{"content":"no title"}'

# 6. Delete the note
curl -i -X DELETE http://localhost:3000/notes/$NOTE_ID

# 7. Check container health
docker compose ps
```

You are done with Stage 1 when every item below is true:

- [ ] `/health` returns `{"status":"ok"}`
- [ ] Creating a note returns it with an `id` and `createdAt`
- [ ] Listing and fetching return the note you created
- [ ] The invalid note returns `400 Bad Request` with a message about `title`
- [ ] Deleting returns `204 No Content`, and fetching it afterwards returns `404`
- [ ] `docker compose ps` shows the api service as `healthy`
- [ ] Your work is committed and tagged `stage-1`

## Break it on purpose

Each experiment takes a few minutes and shows something you will rely on later.

1. **Lose your data.** Create two notes, run `docker compose restart api`, then list notes. They are gone, because they lived in the container’s memory. Stage 3 moves them to storage outside the container.
2. **Change the port mapping.** Change `"3000:3000"` to `"8080:3000"` and run `docker compose up -d`. The API now answers on http://localhost:8080, while the app inside still listens on 3000. Change it back afterwards.
3. **Break the health check.** In `app.controller.ts`, rename the route to `@Get('healthz')`, then run `docker compose up --build`. After about 30 seconds, `docker compose ps` shows `unhealthy`. In Stage 4 and on AWS, an unhealthy copy stops receiving traffic.
4. **Look inside the container.** Run `docker compose exec api sh`, then `ls` and `whoami`. You will see only `dist`, `node_modules` and the package files, and the user is `node`, not `root`. Type `exit` to leave.
5. **Send extra fields.** POST a note with an extra `"admin": true` field. The `forbidNonWhitelisted` setting rejects it with a 400, which protects you from clients sneaking in data you did not expect.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `port is already allocated` or `EADDRINUSE` | `npm run start:dev` or another app is still using port 3000 | Stop the other process, or map a different laptop port such as `"3001:3000"` |
| Code changes do not show up in the container | The image was not rebuilt | Run `docker compose up --build` |
| `Cannot find module '/app/dist/main.js'` | The build output landed somewhere else, or `npm run build` failed | Check the build log in the first Docker stage, and confirm `npm run build` creates `dist/main.js` locally |
| Invalid notes are accepted | The `ValidationPipe` is missing from `main.ts`, or `class-validator` is not installed | Recheck Step 5 and Step 8 |
| `Nest can't resolve dependencies of the AppController` | `AppService` is still referenced somewhere | Remove it from `app.module.ts` and any constructor |
| `npm ci` fails during the Docker build | `package-lock.json` is missing or out of date | Run `npm install` in `api/` to refresh the lock file, then rebuild |
| The container keeps restarting | The app crashes on startup | Run `docker compose logs api` and read the first error |
| Cannot find module ‘./notes.service’ | An import of your own file is missing its .js ending | Write ‘./notes.service.js’ (see the note in Step 2) |

When this stage works, move on to [Stage 2](stage-2-multiple-users.md).

---

[Back to the overview](README.md)
