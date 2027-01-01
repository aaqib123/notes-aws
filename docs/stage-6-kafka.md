# Stage 6: Kafka events

## Goal

By the end of this stage, every change to a note becomes an **event** in Kafka, and a separate service reads those events and keeps statistics per user. The API doesn’t know that service exists, and doesn’t wait for it. No event is ever lost, not even when Kafka is down or the API crashes at the worst moment. Expect this stage to take five to six hours: Kafka brings more new ideas than any stage so far.

### Read alongside

The NestJS tutorial doesn’t cover events. Read the [introduction to Apache Kafka](https://kafka.apache.org/intro) instead, which explains topics and partitions with pictures. It takes about ten minutes. Then read the first half of the page on the [transactional outbox pattern](https://microservices.io/patterns/data/transactional-outbox.html), which you build in Step 4.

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

So a consumer must be **idempotent**: handling an event twice has the same result as handling it once. “Add 1 to the count” is not idempotent. The usual fix is to give every event an ID, and to write down which IDs you have handled. This list is called an **inbox**. An event that is already on it is skipped.

### Saving and announcing are two steps

Here is the obvious way to publish an event, and it has a bug:

```typescript
await db.insert(notes).values(note);
await kafka.send(event); // what if the API crashes just before this line?
```

If the API stops between the two lines, or Kafka is down, the note exists but nobody ever hears about it. Turning the lines around is worse: then you may announce a note that was never saved. This is the **dual write** problem. Postgres and Kafka are two systems, and no transaction covers both.

The **outbox pattern** solves it with something you already have. The API saves the event **in Postgres, in the same transaction as the note**. Either both are saved or neither is. A small loop, the **relay**, then moves events from that table to Kafka and deletes them once Kafka has confirmed.

```mermaid
flowchart LR
    api["API request"] -->|one transaction| db[("Postgres<br/>notes + outbox")]
    db --> relay["Relay<br/>(a loop in the API)"]
    relay --> kafka["Kafka<br/>note-events"]
    kafka --> stats["stats-consumer"]
    stats -->|one transaction| own[("Postgres<br/>stats + inbox")]
```

If the relay crashes after sending but before deleting, it sends the event again. That is at-least-once delivery once more, and the inbox on the other side takes care of it. The outbox and the inbox belong together: the first makes sure nothing is lost, and the second that nothing counts twice.

## Steps

Start from your finished, tagged Stage 5. Each step says which folder to run its commands in.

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
/** Sent to the "note-events" topic, with the owner's ID as the key. */
export interface NoteEvent {
  /** Different for every event, so a consumer can recognise a repeat. */
  id: string;
  type: 'note.created' | 'note.updated' | 'note.deleted';
  /** The note's owner. */
  userId: string;
  noteId: string;
  /** When it happened, as an ISO date. */
  at: string;
}
```

A `.d.ts` file holds only types. They disappear when TypeScript compiles, so nothing from this package runs, and both services can install it as a development dependency.

An event says what happened, in the past tense, and carries IDs rather than the note’s text. Events are kept for days and read by services you haven’t written yet, so leave private content out of them.

### Step 2: Run Kafka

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
  db-data:
  ministack-data:
  kafka-data:
```

The part that confuses everyone is **advertised listeners**. A client first connects to the address you give it, and Kafka answers with the address to use from then on. `kafka:9092` means nothing to a program running on your laptop, and `localhost:9094` means the wrong thing inside a container. So Kafka gets two doors, and each one advertises an address that works for the people using it.

Older guides also run a second server called ZooKeeper. Kafka no longer needs it: the `controller` role, known as **KRaft** mode, replaced it.

Start Kafka and check the topic, in `notes-aws/`:

```bash
export MSYS_NO_PATHCONV=1   # keeps Git Bash from changing /opt/... paths
docker compose up -d kafka-init
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 --describe --topic note-events
```

After a few seconds, you should see three partitions, numbered 0 to 2.

### Step 3: Save events together with the notes

Inside `api/`, install Confluent’s Kafka client and the shared types:

```bash
npm install @confluentinc/kafka-javascript
npm install --save-dev ../packages/events
```

The client is partly written in C++, and npm downloads a ready-made file for your system. You may see older tutorials use `kafkajs`. It has the same methods, but is no longer maintained.

In `api/src/database/schemas.ts`, add `bigserial` to the import from `drizzle-orm/pg-core`, import the event type, and add a table at the end of the file:

```typescript
import { bigserial, boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { NoteEvent } from '@notes-aws/events';
```

```typescript
// Events that still have to go to Kafka. The relay deletes them once they have arrived.
export const outbox = pgTable('outbox', {
  position: bigserial('position', { mode: 'number' }).primaryKey(),
  event: jsonb('event').$type<NoteEvent>().notNull(),
});
```

`bigserial` numbers the rows 1, 2, 3 and so on, so the relay can send them in order. Create the migration and apply it:

```bash
npm run db:generate -- --name=outbox
npm run db:migrate
```

Create `api/src/events/announce.ts`:

```typescript
import { randomUUID } from 'node:crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { NoteEvent } from '@notes-aws/events';
import { outbox, type Note } from '../database/schemas.js';

type Transaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

/** Saves an event in the caller's transaction, so it exists only if the change does. */
export async function announce(tx: Transaction, type: NoteEvent['type'], note: Pick<Note, 'id' | 'ownerId'>) {
  const event = { id: randomUUID(), type, userId: note.ownerId, noteId: note.id, at: new Date().toISOString() };
  await tx.insert(outbox).values({ event });
}
```

The first parameter asks for a transaction, not for the database. If you call it with `this.db`, TypeScript refuses, so nobody can forget the transaction by accident.

In `api/src/notes/notes.service.ts`, add the import:

```typescript
import { announce } from '../events/announce.js';
```

Then replace `create()`, `update()` and `remove()`. Each one now does its two writes inside `transaction()`:

```typescript
  async create(ownerId: string, dto: CreateNoteDto): Promise<Note> {
    const note = await this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(notes)
        .values({ ...dto, ownerId })
        .returning();
      await announce(tx, 'note.created', created);
      return created;
    });
    await this.cache.invalidate(listKey(ownerId));
    return note;
  }

  async update(ownerId: string, id: string, dto: UpdateNoteDto): Promise<Note> {
    const note = await this.db.transaction(async (tx) => {
      // One statement, no read before the write: a concurrent DELETE can't be undone.
      const [updated] = await tx
        .update(notes)
        .set({ ...dto, updatedAt: new Date() })
        .where(this.owned(ownerId, id))
        .returning();
      if (!updated) {
        notFound();
      }
      await announce(tx, 'note.updated', updated);
      return updated;
    });
    await this.cache.invalidate(listKey(ownerId));
    return note;
  }

  async remove(ownerId: string, id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [deleted] = await tx.delete(notes).where(this.owned(ownerId, id)).returning();
      if (!deleted) {
        notFound();
      }
      await announce(tx, 'note.deleted', deleted);
    });
    await this.cache.invalidate(listKey(ownerId));
    try {
      await this.storage.deleteAll(`notes/${id}/`);
    } catch (error) {
      // The note is gone, which is what the user asked for. Only unused files remain.
      this.logger.warn(`Files of note ${id} were not deleted: ${(error as Error).message}`);
    }
  }
```

Drizzle commits when the function returns, and rolls everything back when it throws. That is why `notFound()` inside it is fine: it throws, and nothing is saved.

Two things stay outside on purpose. The cache is cleared after the commit, because before it a reader would only find the old data again. And the files are deleted last, because S3 can’t take part in a Postgres transaction any more than Kafka can. While a transaction is open it holds a database connection, so never wait for another server inside one without a good reason. The relay has one, as you will see.

### Step 4: Send the events to Kafka

Add this line to `api/.env`:

```
KAFKA_BROKERS=localhost:9094
```

And this one to the schema in `api/src/config.ts`, below `REDIS_URL`:

```typescript
  // Comma-separated.
  KAFKA_BROKERS: z.string().min(1).transform((value) => value.split(',')),
```

Create `api/src/events/outbox-relay.ts`:

```typescript
import { setTimeout as sleep } from 'node:timers/promises';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDrizzle } from '@nestjs/drizzle';
import { asc, inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Env } from '../config.js';
import { outbox } from '../database/schemas.js';

const TOPIC = 'note-events';
const BATCH_SIZE = 100;
// Any number works, as long as nothing else in this database uses it.
const RELAY_LOCK = 6001;

/** Moves events from the outbox table to Kafka, in order and at least once. */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly producer: KafkaJS.Producer;
  private stopping = false;
  private loop?: Promise<void>;

  constructor(
    @InjectDrizzle() private readonly db: NodePgDatabase,
    config: ConfigService<Env, true>,
  ) {
    const kafka = new KafkaJS.Kafka({
      kafkaJS: {
        clientId: 'api',
        brokers: config.get('KAFKA_BROKERS', { infer: true }),
        logLevel: KafkaJS.logLevel.NOTHING, // this class does the logging
      },
    });
    this.producer = kafka.producer({
      // idempotent: the client's own retries can't change the order or add copies.
      kafkaJS: { allowAutoTopicCreation: false, idempotent: true },
      'message.timeout.ms': 5000,
    });
  }

  /** Not awaited: the API starts without Kafka, and the client keeps trying to connect. */
  onApplicationBootstrap() {
    this.producer
      .connect()
      .then(() => {
        this.logger.log('Connected to Kafka');
        this.loop = this.run();
      })
      .catch((error: Error) => this.logger.error(`Kafka: ${error.message}`));
  }

  /** Finishes the current batch before the database connection closes. */
  async onModuleDestroy() {
    this.stopping = true;
    await this.loop;
    await this.producer.disconnect();
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        const sent = await this.sendBatch();
        if (sent === BATCH_SIZE) {
          continue; // there is probably more
        }
      } catch (error) {
        this.logger.warn(`Events are waiting, trying again: ${(error as Error).message}`);
      }
      await sleep(1000);
    }
  }

  private sendBatch(): Promise<number> {
    return this.db.transaction(async (tx) => {
      // One copy of the API at a time, or events could overtake each other.
      const { rows } = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${RELAY_LOCK}) AS locked`,
      );
      if (!rows[0].locked) {
        return 0;
      }
      const batch = await tx.select().from(outbox).orderBy(asc(outbox.position)).limit(BATCH_SIZE);
      if (batch.length === 0) {
        return 0;
      }
      await this.producer.send({
        topic: TOPIC,
        // The key decides the partition, so one user's events stay in order.
        messages: batch.map(({ event }) => ({ key: event.userId, value: JSON.stringify(event) })),
      });
      const positions = batch.map((row) => row.position);
      await tx.delete(outbox).where(inArray(outbox.position, positions));
      return batch.length;
    });
  }
}
```

`sendBatch()` is the heart of this stage, so read it slowly:

- **An advisory lock** is a lock on a number instead of on a table. Both API copies run this loop, and the lock lets only one of them send at any moment. The other one gets `false` at once and tries again a second later. Postgres releases the lock when the transaction ends, even if that copy crashes, so nobody can hold it forever.
- **Sending happens before deleting.** `send()` finishes only when Kafka has stored the whole batch. If it fails, the transaction is rolled back and the rows stay.
- **The rows are deleted, not marked as sent.** The table stays tiny, and its size tells you how many events are waiting.

Here the transaction does wait for another server. It can’t get out of hand, because only one connection does this, and `message.timeout.ms` ends it after five seconds.

Create `api/src/events/events.module.ts`:

```typescript
import { Module } from '@nestjs/common';
import { OutboxRelay } from './outbox-relay.js';

@Module({ providers: [OutboxRelay] })
export class EventsModule {}
```

In `api/src/app.module.ts`, import it and add it to `imports`, below `AttachmentsModule`:

```typescript
import { EventsModule } from './events/events.module.js';
```

```typescript
    EventsModule,
```

### Step 5: Test the outbox

The tests have no Kafka, so they switch the relay off and look at the table instead. In `api/vitest.config.ts`, add this line to `env`:

```typescript
      KAFKA_BROKERS: 'unused-in-tests',
```

In `api/test/test-app.ts`, import the relay, and replace it with an empty object, just above `.compile()`:

```typescript
import { OutboxRelay } from '../src/events/outbox-relay.js';
```

```typescript
    .overrideProvider(OutboxRelay)
    .useValue({})
```

In the same file, return the database too, so that a test can look inside:

```typescript
  return { db, send, signUp, close };
```

Create `api/test/outbox.spec.ts`:

```typescript
import { asc, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { outbox } from '../src/database/schemas.js';
import { createTestApp } from './test-app.js';

describe('Outbox', () => {
  let api: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    api = await createTestApp();
  });
  afterAll(() => api.close());

  it('saves one event for every change, and none for a refused one', async () => {
    const ada = await api.signUp('ada@example.com');
    const bob = await api.signUp('bob@example.com');
    const { id } = (await api.send('POST', '/notes', { title: 'Plan' }, ada)).json<{ id: string }>();
    const url = `/notes/${id}`;
    await api.send('PATCH', url, { title: 'Better plan' }, ada);
    await api.send('PATCH', url, { title: 'Not yours' }, bob);
    await api.send('DELETE', url, undefined, ada);

    const rows = await api.db.select().from(outbox).orderBy(asc(outbox.position));
    expect(rows.map(({ event }) => event.type)).toEqual(['note.created', 'note.updated', 'note.deleted']);
    expect(rows.every(({ event }) => event.noteId === id)).toBe(true);
  });

  it("doesn't save a note whose event can't be saved", async () => {
    const carol = await api.signUp('carol@example.com');
    await api.db.execute(sql`ALTER TABLE outbox RENAME TO outbox_gone`);
    expect((await api.send('POST', '/notes', { title: 'Lost' }, carol)).statusCode).toBe(500);
    expect((await api.send('GET', '/notes', undefined, carol)).json()).toEqual([]);
  });
});
```

The second test is the one that matters. It breaks the outbox, and proves that the note isn’t saved either. It prints a long error, which is expected. Run them all:

```bash
npm test
```

### Step 6: Write the stats consumer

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
    "start:dev": "node --watch --env-file=../api/.env src/main.ts",
    "typecheck": "tsc --noEmit"
  }
}
```

Inside `stats-consumer/`, install its dependencies:

```bash
npm install @confluentinc/kafka-javascript pg
npm install --save-dev typescript @types/node@24 @types/pg ../packages/events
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
import { Pool } from 'pg';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

const db = new Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5000 });
db.on('error', (error) => console.error(`Postgres: ${error.message}`));

// This service owns the "stats" schema. The API never touches it.
// The lock makes copies that start at the same time wait for each other.
await db.query(`
  SELECT pg_advisory_xact_lock(6002);
  CREATE SCHEMA IF NOT EXISTS stats;
  CREATE TABLE IF NOT EXISTS stats.users (
    user_id uuid PRIMARY KEY,
    created integer NOT NULL DEFAULT 0,
    updated integer NOT NULL DEFAULT 0,
    deleted integer NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS stats.inbox (
    event_id uuid PRIMARY KEY,
    handled_at timestamptz NOT NULL DEFAULT now()
  );
  -- Kafka deletes events after a week or two, so older ones can't come back.
  DELETE FROM stats.inbox WHERE handled_at < now() - interval '30 days';
`);

const COLUMNS = new Map([
  ['note.created', 'created'],
  ['note.updated', 'updated'],
  ['note.deleted', 'deleted'],
]);

/** Null for anything that isn't a note event, which would otherwise be retried forever. */
function parse(value: Buffer | null): NoteEvent | null {
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  try {
    const event = JSON.parse(String(value));
    return uuid.test(event?.id) && uuid.test(event.userId) ? event : null;
  } catch {
    return null;
  }
}

/** Counts the event, unless it was counted before. Both writes are one statement, so one transaction. */
async function record(event: NoteEvent): Promise<string> {
  const column = COLUMNS.get(event.type);
  if (!column) {
    return 'ignored';
  }
  const { rowCount } = await db.query(
    `WITH fresh AS (
       INSERT INTO stats.inbox (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id
     )
     INSERT INTO stats.users (user_id, ${column}) SELECT $2, 1 FROM fresh
     ON CONFLICT (user_id) DO UPDATE SET ${column} = users.${column} + 1`,
    [event.id, event.userId],
  );
  return rowCount === 1 ? 'counted' : 'already counted';
}

const kafka = new KafkaJS.Kafka({
  kafkaJS: {
    clientId: 'stats-consumer',
    brokers: required('KAFKA_BROKERS').split(','),
    logLevel: KafkaJS.logLevel.ERROR,
  },
});
// fromBeginning: a group that has never committed starts with the oldest event.
const consumer = kafka.consumer({ kafkaJS: { groupId: 'stats', fromBeginning: true } });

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
    const result = await record(event);
    console.log(`${event.type} by ${event.userId}: ${result} (${position})`);
  },
});
console.log('Waiting for events');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await consumer.disconnect(); // commits, and hands the partitions over at once
    await db.end();
  });
}
```

The SQL in `record()` does the inbox and the counting in one go. The first part, `fresh`, tries to write the event’s ID down. If the ID is already there, `fresh` is empty, so the second part has nothing to insert and the count stays as it is. Because it is a single statement, Postgres does all of it or none of it. A crash can’t leave an event that is marked as handled but was never counted.

Why not keep the numbers in Redis? Because of the test from Stage 5: if Redis loses everything, nothing important may be lost.

The consumer uses the same Postgres server as the API, but in a **schema** of its own, which is like a folder for tables. The rule is that each service touches only its own tables. If the consumer read the `notes` table directly, you could never change that table again without breaking it.

Two kinds of failure are handled differently on purpose:

- **A broken message** is skipped. Retrying can’t fix it, and it would block every event behind it. This is known as a **poison pill**.
- **A failing database** makes `record` throw. The client then delivers the same event again later, so nothing is lost.

An unknown event type is ignored rather than treated as an error. That lets the API add new types later without breaking this service.

### Step 7: Build both services from the repo root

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
**/.env
.git
```

The `.env` line matters: without it, `COPY api ./` would bake your secrets into an image.

In `docker-compose.yml`, change the `build` line of the shared `x-api` block, and add the Kafka address to its `environment`:

```yaml
  build:
    context: .
    dockerfile: api/Dockerfile
```

```yaml
    - KAFKA_BROKERS=kafka:9092
```

The API has no `depends_on` for Kafka, because it can start and serve notes without it. Events simply wait in the outbox.

Change the `build` block of the `migrate` service in the same way:

```yaml
    build:
      context: .
      dockerfile: api/Dockerfile
      target: build
```

Then add the new service:

```yaml
  stats-consumer:
    build:
      context: .
      dockerfile: stats-consumer/Dockerfile
    environment:
      - KAFKA_BROKERS=kafka:9092
      - DATABASE_URL=postgres://notes:notes@db:5432/notes
    depends_on:
      kafka-init:
        condition: service_completed_successfully
      db:
        condition: service_healthy
    restart: unless-stopped
```

It gets only the two settings it needs. It has no reason to know the JWT secret, so it isn’t given `api/.env`.

### Step 8: Run it and save your work

In `notes-aws/`:

```bash
docker compose up --build
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 6: Kafka events with an outbox, and a stats consumer"
git tag stage-6
git push origin main
git push origin stage-6
```

## Checkpoint

Run these in one terminal, in Git Bash or WSL on Windows.

```bash
export MSYS_NO_PATHCONV=1   # keeps Git Bash from changing /opt/... paths
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
kafka() { docker compose exec -T kafka /opt/kafka/bin/"$@" --bootstrap-server localhost:9092; }
db() { docker compose exec -T db psql -U notes -d notes -c "$1"; }
stats() { db "SELECT created, updated, deleted FROM stats.users WHERE user_id = '$USER_ID'"; }
waiting() { db "SELECT count(*) AS waiting FROM outbox"; }
create() { curl -s -X POST $API/notes -H "$AUTH" -H "$JSON" -d '{"title":"Event test"}' | field id; }

# 1. Sign up, create five notes, change one and delete it
AUTH="Authorization: Bearer $(curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d "{\"email\":\"eve$(date +%s)@example.com\",\"password\":\"correct horse battery\"}" | field accessToken)"
USER_ID=$(curl -s $API/me -H "$AUTH" | field id)
for i in 1 2 3 4 5; do NOTE_ID=$(create); done
curl -s -o /dev/null -X PATCH $API/notes/$NOTE_ID -H "$AUTH" -H "$JSON" -d '{"title":"Changed"}'
curl -s -X DELETE $API/notes/$NOTE_ID -H "$AUTH"

# 2. The consumer heard about all of it
sleep 4
stats
docker compose logs --tail 7 --no-log-prefix stats-consumer

# 3. How far has the group read?
sleep 5
kafka kafka-consumer-groups.sh --describe --group stats

# 4. Create notes while the consumer is stopped
docker compose stop stats-consumer
for i in 1 2 3; do create; done
sleep 2
stats
kafka kafka-consumer-groups.sh --describe --group stats

# 5. Start it again: it catches up
docker compose start stats-consumer
sleep 10
stats

# 6. The hard one: Kafka is down, and the API restarts before it comes back
docker compose stop kafka
curl -s -o /dev/null -w "%{http_code} in %{time_total}s\n" -X POST $API/notes -H "$AUTH" -H "$JSON" \
  -d '{"title":"While Kafka is down"}'
docker compose restart api-1 api-2
waiting
docker compose start kafka
sleep 45
waiting
stats
```

You are done with Stage 6 when every item below is true:

- [ ] Step 2 shows `created` 5, `updated` 1 and `deleted` 1
- [ ] All of Eve’s events in the log have the same partition number, with rising offsets
- [ ] In step 3, `LAG` is 0 for every partition that has events
- [ ] With the consumer stopped, creating notes still works, `created` stays at 5, and `LAG` shows 3
- [ ] After starting it again, `created` is 8
- [ ] With Kafka stopped, creating a note is as fast as ever, and one event waits in the outbox, even after both copies restarted
- [ ] Once Kafka is back, nothing is waiting and `created` is 9
- [ ] `npm test` passes in `api/`
- [ ] Your work is committed and tagged `stage-6`

**Lag** is how many events a group still has to read. It is the number to watch in production: if it keeps growing, your consumers can’t keep up. The size of the outbox is the other one: if that grows, events aren’t reaching Kafka.

## Break it on purpose

Keep the terminal from the Checkpoint open, because these use its helpers.

1. **Replay history.** Kafka still has every event, so you can rebuild the statistics from nothing. Stop the consumer, delete its data, move the group back to the start, and start it again:

   ```bash
   replay() { kafka kafka-consumer-groups.sh --group stats --topic note-events --reset-offsets --to-earliest --execute; }
   docker compose stop stats-consumer
   db "TRUNCATE stats.users, stats.inbox"
   replay
   docker compose start stats-consumer
   ```

   After a few seconds, `stats` shows the same numbers as before. Do it again without the `TRUNCATE`: the log says `already counted` for every event, and the numbers don’t change. Then do it with only `TRUNCATE stats.inbox`, and every number doubles. That is what the inbox protects you from. The first version of the command repairs it.
2. **Crash at the worst moment.** In `outbox-relay.ts`, add `throw new Error('crash');` just below the `send()` call, rebuild, and create a note. Kafka has the event, but the row was never deleted, so the relay sends it again every second. The consumer’s log shows one `counted` and then only `already counted`. Undo the change.
3. **Send a poison pill.** Run the command below, then create a note. The log shows `Skipped an unreadable message`, and the note is still counted.

   ```bash
   echo "not json" | kafka kafka-console-producer.sh --topic note-events
   ```
4. **Break the consumer’s database.** Rename the inbox, create a note, and watch the log:

   ```bash
   db "ALTER TABLE stats.inbox RENAME TO inbox_gone"
   create
   docker compose logs --tail 5 stats-consumer
   stats
   db "ALTER TABLE stats.inbox_gone RENAME TO inbox"
   ```

   The note isn’t counted, but it isn’t lost either: Kafka delivers the same event again until it works, and a few seconds after the last command it is counted. Compare that with the poison pill, which was skipped. Knowing which errors are worth a retry is half the work in a consumer.
5. **Run three consumers.** Run `docker compose up -d --scale stats-consumer=3`, then describe the group again. Each partition now has a different `CONSUMER-ID`. Kill one with `docker kill`, and its partition moves to another within a minute.
6. **Use the wrong door.** In `docker-compose.yml`, change the API’s `KAFKA_BROKERS` to `kafka:9094` and run `docker compose up -d`. The first connection works, but Kafka then sends the client to `localhost:9094`, which inside the container is the API itself. Notes still work, and events pile up in the outbox. Change it back, and they all arrive.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `Config validation error: KAFKA_BROKERS` | The setting is missing from `api/.env`, `vitest.config.ts`, or the `x-api` block in Compose | Recheck Steps 4, 5 and 7 |
| `npm install` fails with `node-gyp` errors | The ready-made file couldn’t be downloaded, so npm tried to compile the client | Run the same command again. If it keeps failing, check whether a proxy blocks `github.com` |
| `relation "outbox" does not exist` | The migration wasn’t created or applied | Recheck Step 3, and `docker compose logs migrate` |
| `Events are waiting, trying again: Local: Message timed out` | Kafka is down, still starting, or doesn’t have the topic | Check `docker compose ps`, then run `docker compose up kafka-init` and read its output |
| `Connected to Kafka` never appears in the API’s log | The address is wrong | In Docker it is `kafka:9092`, and on your laptop `localhost:9094` |
| `kafka` stops with exit code 137 | Docker ran out of memory | Give Docker at least 4 GB in its settings |
| `OCI runtime exec failed ... C:/Program Files/Git/opt/kafka` | Git Bash changed the path | Run `export MSYS_NO_PATHCONV=1` |
| `Cannot find module '@notes-aws/events'` during the build | The build context is still `./api` | Recheck the `build` blocks in Step 7 |
| `stats` shows no rows | `USER_ID` belongs to a user without events, or the consumer isn’t running | Check `docker compose logs stats-consumer` |

When this stage works, move on to [Stage 7](stage-7-sharing.md), or skip straight to [Stage 8](stage-8-migrate-to-aws.md).

---

[Back to the overview](README.md)
