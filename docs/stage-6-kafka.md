# Stage 6: Kafka events

## Goal

By the end of this stage, every note that is created or deleted becomes an **event** in Kafka, and a separate service reads those events and keeps statistics per user. The API doesn’t know that service exists, and doesn’t wait for it. Expect this stage to take four to five hours: Kafka brings more new ideas than any stage so far.

### Read alongside

The NestJS tutorial doesn’t cover events. Read the [introduction to Apache Kafka](https://kafka.apache.org/intro) instead, which explains topics and partitions with pictures. It takes about ten minutes.

## Concepts

### Events instead of calls

Suppose you want statistics, then email notifications, then a search index. If the API calls each of those services after saving a note, every note gets slower, and one broken service breaks note-taking.

With **events**, the API announces what happened (“Ada created note 7”) and moves on. Any number of services can listen, now or later, without changing the API. The API is the **producer** and each listener is a **consumer**.

### Topics, partitions and offsets

**Kafka** is a server, called a **broker**, that stores events in named logs called **topics**. A log only grows at the end. Reading doesn’t remove anything: each consumer just remembers how far it got.

A topic is split into **partitions**, so several consumers can share the work. An event’s position in its partition is its **offset**.

```mermaid
flowchart LR
    api1["api-1"] --> p0
    api2["api-2"] --> p1
    api2 --> p2
    subgraph topic ["topic: note-events"]
      p0["partition 0<br/>offsets 0, 1, 2 ..."]
      p1["partition 1<br/>offsets 0, 1 ..."]
      p2["partition 2<br/>offsets 0, 1, 2, 3 ..."]
    end
    p0 --> c["stats-consumer<br/>group: stats"]
    p1 --> c
    p2 --> c
```

Kafka keeps order **within** a partition, not across partitions. You choose the partition through the event’s **key**: the same key always goes to the same partition. This lesson uses the user’s ID as the key, so one user’s events stay in order.

### Consumer groups

Consumers with the same **group ID** share the partitions between them, and each partition is read by only one member at a time. If one stops, Kafka hands its partitions to the others, which is called a **rebalance**. With three partitions, up to three members can work at once, and a fourth would sit idle.

A second group, such as `emails`, would get every event as well, independently of `stats`.

### At least once

A consumer regularly tells Kafka which offset it has reached, which is called **committing**. If it crashes after handling an event but before committing, it gets the same event again after restarting. This is **at-least-once** delivery: nothing is skipped, but duplicates happen.

So a consumer must be **idempotent**: handling an event twice has the same result as handling it once. “Add 1 to the count” is not idempotent. “Put note 7 in the set of created notes” is, because a set can’t hold the same item twice. The count is then simply the size of the set.

### Saving and announcing are two steps

The API saves a note in MinIO, then sends the event. If it crashes in between, the note exists but nobody hears about it. This is the **dual write** problem, and this stage accepts it, because slightly wrong statistics hurt nobody. When events matter more, the usual answer is the **outbox pattern**: save the event together with the data, and have a separate process send it.

## Steps

All paths are relative to `notes-aws/`. Start from your finished, tagged Stage 5.

### Step 1: Describe the events once

Both services need to agree on what an event looks like, so its type goes in a small shared package. Create `packages/events/package.json`:

```json
{
  "name": "@notes-aws/events",
  "version": "1.0.0",
  "private": true,
  "types": "index.d.ts"
}
```

Create `packages/events/index.d.ts`:

```typescript
/** Sent to the "note-events" topic, with the user's ID as the key. */
export interface NoteEvent {
  type: 'note.created' | 'note.deleted';
  userId: string;
  noteId: string;
  /** When it happened, as an ISO date. */
  at: string;
}
```

A `.d.ts` file holds only types. They disappear when TypeScript compiles, so nothing from this package runs, and both services can install it as a development dependency.

An event says what happened, in the past tense, and carries IDs rather than the note’s text. Events are kept for days and read by services you haven’t written yet, so leave private content out of them.

### Step 2: Run Kafka

Add this line to `.env`, and the same line to `.env.example`:

```
KAFKA_BROKERS=localhost:9094
```

In `docker-compose.yml`, add two services next to `redis`:

```yaml
  kafka:
    image: apache/kafka:4.2.0
    ports:
      - "127.0.0.1:9094:9094"
    environment:
      # One server that stores events (broker) and manages the cluster (controller).
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@localhost:9093
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      # Two addresses: one for containers, one for programs on your laptop.
      KAFKA_LISTENERS: INTERNAL://:9092,LAPTOP://:9094,CONTROLLER://:9093
      KAFKA_ADVERTISED_LISTENERS: INTERNAL://kafka:9092,LAPTOP://localhost:9094
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: INTERNAL:PLAINTEXT,LAPTOP:PLAINTEXT,CONTROLLER:PLAINTEXT
      KAFKA_INTER_BROKER_LISTENER_NAME: INTERNAL
      # Kafka normally keeps three copies of its own data. There is only one server here.
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: 1
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: "false"
      KAFKA_LOG_DIRS: /var/lib/kafka/data
      KAFKA_HEAP_OPTS: -Xms512m -Xmx512m
    volumes:
      - kafka-data:/var/lib/kafka/data
    healthcheck:
      test: ["CMD", "/opt/kafka/bin/kafka-topics.sh", "--bootstrap-server", "localhost:9092", "--list"]
      interval: 10s
      timeout: 10s
      retries: 6
    restart: unless-stopped

  # Creates the topic, then exits.
  kafka-init:
    image: apache/kafka:4.2.0
    command: >
      /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092
      --create --if-not-exists --topic note-events --partitions 3
    depends_on:
      kafka:
        condition: service_healthy
```

Add its volume at the bottom of the file:

```yaml
volumes:
  minio-data:
  redis-data:
  kafka-data:
```

The part that confuses everyone is **advertised listeners**. A client first connects to the address you give it, and Kafka answers with the address to use from then on. `kafka:9092` means nothing to a program running on your laptop, and `localhost:9094` means the wrong thing inside a container. So Kafka gets two doors, and each one advertises an address that works for the people using it.

Older guides also run a second server called ZooKeeper. Kafka no longer needs it: the `controller` role, known as **KRaft** mode, replaced it.

Start Kafka and check the topic:

```bash
docker compose up -d kafka-init
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 --describe --topic note-events
```

After a few seconds, you should see three partitions, numbered 0 to 2. In Git Bash, run `export MSYS_NO_PATHCONV=1` first, or it will change `/opt/kafka/...` into a Windows path.

### Step 3: Publish events from the API

Install Confluent’s Kafka client and the shared types:

```bash
cd api
npm install @confluentinc/kafka-javascript
npm install --save-dev ../packages/events
```

The client is partly written in C++, and npm downloads a ready-made file for your system. You may see older tutorials use `kafkajs`. It has the same methods, but is no longer maintained.

Add this line at the end of `api/src/config.ts`:

```typescript
export const kafkaBrokers = () => required('KAFKA_BROKERS').split(',');
```

Create `api/src/events/events.service.ts`:

```typescript
import { KafkaJS } from '@confluentinc/kafka-javascript';
import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type { NoteEvent } from '@notes-aws/events';
import { kafkaBrokers } from '../config.js';

const TOPIC = 'note-events';

/** Announces what happened to notes. Never makes a request wait, and never makes it fail. */
@Injectable()
export class EventsService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(EventsService.name);
  private readonly producer = new KafkaJS.Kafka({
    kafkaJS: { clientId: 'api', brokers: kafkaBrokers(), logLevel: KafkaJS.logLevel.ERROR },
  }).producer({ kafkaJS: { allowAutoTopicCreation: false } });

  /** Not awaited: the API starts without Kafka, and the client keeps trying to connect. */
  onModuleInit() {
    this.producer
      .connect()
      .then(() => this.logger.log('Connected to Kafka'))
      .catch((error: Error) => this.logger.error(`Kafka: ${error.message}`));
  }

  /** Sends the events that are still waiting, then closes the connection. */
  async onApplicationShutdown() {
    await this.producer.disconnect();
  }

  publish(event: Omit<NoteEvent, 'at'>): void {
    const value = JSON.stringify({ ...event, at: new Date().toISOString() } satisfies NoteEvent);
    // The key decides the partition, so one user's events stay in order.
    this.producer
      .send({ topic: TOPIC, messages: [{ key: event.userId, value }] })
      .catch((error: Error) =>
        this.logger.error(`Lost ${event.type} for note ${event.noteId}: ${error.message}`),
      );
  }
}
```

`publish` returns nothing, not even a promise, so no caller can wait for it by accident. The `.catch` is essential: in Node, a failed promise that nobody handles stops the whole process.

Create `api/src/events/events.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { EventsService } from './events.service.js';

@Module({
  providers: [EventsService],
  exports: [EventsService],
})
export class EventsModule {}
```

Replace `api/src/notes/notes.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { NotesController } from './notes.controller.js';
import { NotesService } from './notes.service.js';

@Module({
  imports: [StorageModule, RedisModule, EventsModule],
  controllers: [NotesController],
  providers: [NotesService],
})
export class NotesModule {}
```

In `api/src/notes/notes.service.ts`, add the import and the third constructor parameter:

```typescript
import { EventsService } from '../events/events.service.js';
```

```typescript
  constructor(
    private readonly storage: StorageService,
    private readonly cache: CacheService,
    private readonly events: EventsService,
  ) {}
```

Then publish as the last step of `create`, just before `return note;`:

```typescript
    this.events.publish({ type: 'note.created', userId: ownerId, noteId: note.id });
```

And as the last line of `remove`:

```typescript
    this.events.publish({ type: 'note.deleted', userId: ownerId, noteId: id });
```

Always publish after saving. An event about a note that then failed to save would be a lie.

### Step 4: Write the stats consumer

This service has no HTTP routes, so it doesn’t need NestJS. It is one TypeScript file, and Node runs it directly: since version 24, Node removes the types by itself, so there is no build step.

Create `stats-consumer/package.json`:

```json
{
  "name": "stats-consumer",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node src/main.ts",
    "start:dev": "node --watch --env-file=../.env src/main.ts",
    "typecheck": "tsc --noEmit"
  }
}
```

Install its dependencies:

```bash
cd stats-consumer
npm install @confluentinc/kafka-javascript ioredis
npm install --save-dev typescript @types/node@24 ../packages/events
```

Create `stats-consumer/tsconfig.json`. Node ignores this file, but your editor and `npm run typecheck` use it. `erasableSyntaxOnly` warns about the few TypeScript features Node can’t simply remove.

```json
{
  "compilerOptions": {
    "module": "nodenext",
    "target": "es2024",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true,
    "types": ["node"]
  },
  "include": ["src"]
}
```

Create `stats-consumer/src/main.ts`:

```typescript
import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { NoteEvent } from '@notes-aws/events';
import { Redis } from 'ioredis';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

const redis = new Redis(required('REDIS_URL'));
redis.on('error', (error) => console.error(`Redis: ${error.message}`));

const kafka = new KafkaJS.Kafka({
  kafkaJS: {
    clientId: 'stats-consumer',
    brokers: required('KAFKA_BROKERS').split(','),
    logLevel: KafkaJS.logLevel.ERROR,
  },
});
// fromBeginning: a group that has never committed starts with the oldest event.
const consumer = kafka.consumer({ kafkaJS: { groupId: 'stats', fromBeginning: true } });

/** Null for anything that isn't a note event, which would otherwise be retried forever. */
function parse(value: Buffer | null): NoteEvent | null {
  try {
    const event = JSON.parse(String(value));
    return event?.type && event.userId && event.noteId ? event : null;
  } catch {
    return null;
  }
}

/** Safe to repeat: adding the same note to a set twice changes nothing. */
async function record(event: NoteEvent): Promise<void> {
  if (event.type === 'note.created') {
    await redis.sadd(`stats:${event.userId}:created`, event.noteId);
  } else if (event.type === 'note.deleted') {
    await redis.sadd(`stats:${event.userId}:deleted`, event.noteId);
  }
}

await consumer.connect();
await consumer.subscribe({ topics: ['note-events'] });
await consumer.run({
  eachMessage: async ({ partition, message }) => {
    const position = `partition ${partition}, offset ${message.offset}`;
    const event = parse(message.value);
    if (!event) {
      console.warn(`Skipped an unreadable message at ${position}`);
      return;
    }
    await record(event);
    console.log(`${event.type} by ${event.userId} (${position})`);
  },
});
console.log('Waiting for events');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await consumer.disconnect(); // commits, and hands the partitions over at once
    redis.disconnect();
  });
}
```

Two kinds of failure are handled differently on purpose:

- **A broken message** is skipped. Retrying can’t fix it, and it would block every event behind it. This is known as a **poison pill**.
- **A failing Redis** makes `record` throw. The client then delivers the same event again later, so nothing is lost.

An unknown event type is ignored rather than treated as an error. That lets the API add new types later without breaking this service.

### Step 5: Build both services from the repo root

Both Dockerfiles need more than their own folder now, because `packages/` sits outside it. Docker can only copy files from the **build context**, so the context becomes the repo root.

Replace `api/Dockerfile`:

```dockerfile
# Stage 1: build the app
FROM node:24-alpine AS build
WORKDIR /repo/api
COPY packages/events ../packages/events
COPY api/package*.json ./
RUN npm ci
COPY api ./
RUN npm run build

# Stage 2: run the app
FROM node:24-alpine
WORKDIR /repo/api
ENV NODE_ENV=production
COPY api/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /repo/api/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
```

The folders inside the image mirror the repo, so that `../packages/events` in `package.json` still points to the right place. The second stage doesn’t need the shared package, since types are gone by then.

Create `stats-consumer/Dockerfile`:

```dockerfile
FROM node:24-alpine
WORKDIR /repo/stats-consumer
ENV NODE_ENV=production
COPY stats-consumer/package*.json ./
RUN npm ci --omit=dev
COPY stats-consumer/src ./src
USER node
CMD ["node", "src/main.ts"]
```

Docker reads `.dockerignore` from the context, so it has to move too. Delete `api/.dockerignore`, and create `.dockerignore` in the repo root:

```
**/node_modules
**/dist
.git
.env
```

The `.env` line matters: without it, a careless `COPY . .` would bake your secrets into an image.

In `docker-compose.yml`, change the `build` line of the shared API block, and add the Kafka address under its `environment`:

```yaml
  build:
    context: .
    dockerfile: api/Dockerfile
```

```yaml
    - KAFKA_BROKERS=kafka:9092
```

The API has no `depends_on` for Kafka, because it can start and serve notes without it.

Then add the new service:

```yaml
  stats-consumer:
    build:
      context: .
      dockerfile: stats-consumer/Dockerfile
    environment:
      - KAFKA_BROKERS=kafka:9092
      - REDIS_URL=redis://redis:6379
    depends_on:
      kafka-init:
        condition: service_completed_successfully
      redis:
        condition: service_healthy
    restart: unless-stopped
```

It gets only the two settings it needs. It has no reason to know the JWT secret, so it isn’t given `.env`.

### Step 6: Run it and save your work

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 6: Kafka events and a stats consumer"
git tag stage-6
git push origin main
git push origin stage-6
```

## Checkpoint

Run these in Git Bash or WSL on Windows.

```bash
export MSYS_NO_PATHCONV=1   # keeps Git Bash from changing /opt/... paths
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
kafka() { docker compose exec -T kafka /opt/kafka/bin/"$@" --bootstrap-server localhost:9092; }
stats() { for s in created deleted; do
  echo "$s: $(docker compose exec -T redis redis-cli scard stats:$USER_ID:$s)"; done; }
create() { curl -s -X POST $API/notes -H "Authorization: Bearer $EVE" -H "$JSON" \
  -d '{"title":"Event test","content":"text"}' | field id; }

# 1. Sign up a new user, create five notes and delete one
EMAIL="eve$(date +%s)@example.com"
EVE=$(curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d "{\"email\":\"$EMAIL\",\"password\":\"correct horse battery\"}" | field accessToken)
USER_ID=$(curl -s $API/me -H "Authorization: Bearer $EVE" | field id)
for i in 1 2 3 4 5; do NOTE_ID=$(create); done
curl -s -X DELETE $API/notes/$NOTE_ID -H "Authorization: Bearer $EVE"

# 2. The consumer heard about all of it
sleep 2
stats
docker compose logs --tail 6 stats-consumer

# 3. How far has the group read?
kafka kafka-consumer-groups.sh --describe --group stats

# 4. Create notes while the consumer is stopped
docker compose stop stats-consumer
for i in 1 2 3; do create; done
stats
kafka kafka-consumer-groups.sh --describe --group stats

# 5. Start it again: it catches up
docker compose start stats-consumer
sleep 10
stats
```

You are done with Stage 6 when every item below is true:

- [ ] Step 2 shows `created: 5` and `deleted: 1`
- [ ] All of Eve’s events in the log have the same partition number, with rising offsets
- [ ] In step 3, `LAG` is 0 for every partition that has events, once the consumer has committed (this can take five seconds)
- [ ] With the consumer stopped, creating notes still works, `created` stays at 5, and `LAG` shows 3
- [ ] After starting it again, `created` is 8
- [ ] Your work is committed and tagged `stage-6`

**Lag** is how many events a group still has to read. It is the number to watch in production: if it keeps growing, your consumers can’t keep up.

## Break it on purpose

Keep the terminal from the Checkpoint open, because these use its helpers.

1. **Replay history.** Kafka still has every event, so you can rebuild the statistics from nothing. Stop the consumer, delete the numbers, move the group back to the start, and start it again:

   ```bash
   docker compose stop stats-consumer
   docker compose exec redis redis-cli del stats:$USER_ID:created stats:$USER_ID:deleted
   kafka kafka-consumer-groups.sh --group stats --topic note-events --reset-offsets --to-earliest --execute
   docker compose start stats-consumer
   ```

   After a few seconds, `stats` shows the same numbers as before. Now do it once more without the `del` line. Every event is handled a second time, and the numbers don’t change, because the consumer is idempotent.
2. **Stop Kafka.** Run `docker compose stop kafka`, and create a note. It returns just as fast as before. Start Kafka again within five minutes, and the event arrives late but safely, because the client kept it in memory. If you restart the API in between, the event is lost: that is the dual write problem from the Concepts section.
3. **Send a poison pill.** Run the command below, then create a note. The log shows `Skipped an unreadable message`, and the note is still counted.

   ```bash
   echo "not json" | kafka kafka-console-producer.sh --topic note-events
   ```
4. **Run three consumers.** Run `docker compose up -d --scale stats-consumer=3`, then describe the group again. Each partition now has a different `CONSUMER-ID`. Kill one with `docker kill`, and its partition moves to another within a minute.
5. **Use the wrong door.** In `docker-compose.yml`, change the API’s `KAFKA_BROKERS` to `kafka:9094` and run `docker compose up -d`. The first connection works, but Kafka then sends the client to `localhost:9094`, which inside the container is the API itself. Notes still work, and events never arrive. Change it back.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `KAFKA_BROKERS must be set` at startup | The setting is missing from `.env`, or from the shared block in Compose | Recheck Steps 2 and 5 |
| `Cannot send without awaiting connect()` in the API log | Kafka wasn’t reachable yet when the note was created | Wait for `Connected to Kafka` in the log |
| `Unknown topic or partition` | The topic doesn’t exist | Run `docker compose up kafka-init` and read its output |
| `kafka` stops with exit code 137 | Docker ran out of memory | Give Docker at least 4 GB in its settings |
| The API works in Docker but can’t reach Kafka with `npm run start:dev` | It uses the containers’ address | Set `KAFKA_BROKERS=localhost:9094` in `.env` |
| `OCI runtime exec failed ... C:/Program Files/Git/opt/kafka` | Git Bash changed the path | Run `export MSYS_NO_PATHCONV=1` |
| `Cannot find module '@notes-aws/events'` during the build | The build context is still `./api` | Recheck the `build` block in Step 5 |
| The numbers in `stats` are all 0 | `USER_ID` belongs to a user without events, or the consumer isn’t running | Check `docker compose logs stats-consumer` |

When this stage works, move on to [Stage 7](stage-7-sharing.md), or skip straight to [Stage 8](stage-8-migrate-to-aws.md).

---

[Back to the overview](README.md)
