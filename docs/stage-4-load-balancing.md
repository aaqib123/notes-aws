# Stage 4: Load balancing with nginx

## Goal

By the end of this stage, two copies of the API run behind a load balancer, and stopping one of them does not take the app down. You will also see what goes wrong when each copy keeps something in its own memory, which is the problem Stage 5 solves. Expect this stage to take two to three hours.

### Read alongside

The “Add health checks” section of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) separates a liveness check from a readiness check, as this lesson does. It uses the `@nestjs/terminus` package, which is worth having once you check many services. Here there is only one to check, so a few lines of your own are enough.

## Concepts

### Load balancers

A **load balancer** is a server that receives every request and passes each one on to one of several identical copies of your app. Clients only know the load balancer’s address. This gives you two things:

- **Capacity**: two copies can do about twice the work of one.
- **Availability**: when one copy crashes or restarts, the others keep answering.

**nginx** (say “engine x”) is a web server that is also a popular load balancer. A server that sits in front of others like this is called a **reverse proxy**, and the servers behind it are its **upstream**. By default nginx takes turns between them, which is called **round robin**. On AWS, an Application Load Balancer does this job.

### Stateless apps

Any copy may get any request, so no copy may remember something the others need. An app like that is called **stateless**: its data lives in shared services, and every copy can be replaced at any time.

| Data | Where it lives | Works with two copies? |
| --- | --- | --- |
| Users, notes and refresh tokens | Postgres | Yes, both copies use the same database |
| Attached files | S3 storage (MiniStack) | Yes, for the same reason |
| Access tokens | Nowhere: the signature is checked with the shared secret | Yes, either copy can verify a token |
| Rate-limit counters | The memory of the copy that counted | **No** |

The last row is a real bug, and this stage lets you watch it happen.

### Liveness and readiness

“Is it healthy?” is really two questions:

- **Liveness**: is the process running and answering? If not, restart it. `/health` answers this.
- **Readiness**: can it do useful work right now? If not, stop sending it requests, but don’t restart it. The new `/ready` answers this by asking Postgres.

Mixing them up causes trouble. If the liveness check failed whenever Postgres was down, Docker or AWS would keep restarting perfectly good API copies, which can’t fix Postgres.

`/ready` checks Postgres and not the file storage. Every request needs the database, but only attachments need the storage. Without it, a copy can still do most of its work, so it should keep getting requests.

### Passive and active health checks

The free version of nginx uses **passive** checks: it learns that a copy is down when a real request to it fails, retries that request on the other copy, and avoids the failed one for a while. AWS’s load balancer uses **active** checks: it calls a health URL every few seconds, and stops sending traffic to copies that fail it. You will point it at `/ready` in Stage 8.

### Databases run out of connections

Every copy opens its own pool of database connections, up to ten in this app. Postgres accepts a fixed number in total, 100 by default, because each one costs it memory. So there is a sum to keep in mind whenever you add copies:

> copies × pool size must stay below what the database accepts

Two copies are nowhere near the limit. Twenty would be, and the errors would appear in the copies that did nothing wrong. A small database on AWS accepts fewer connections than a large one, so you will meet this sum again.

### Who is calling?

From the API’s point of view, every request now comes from nginx. nginx therefore adds an `X-Forwarded-For` header holding the client’s address. Anyone can send that header, though, so the API must only believe it when it comes from a proxy it trusts. Your rate limits depend on this address being right.

## Steps

Start from your finished, tagged Stage 3. Run npm commands inside `api/` and `docker compose` commands in `notes-aws/`.

### Step 1: Add the readiness and whoami endpoints

Replace `api/src/health.controller.ts`. `/whoami` shows which copy answered and which client address it saw. It exists for learning; you wouldn’t publish it in a real product.

```typescript
import { hostname } from 'node:os';
import { Public } from '@nestjs/authentication';
import { Controller, Get, Ip, ServiceUnavailableException } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { SkipThrottle } from '@nestjs/throttler';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

@Public()
@SkipThrottle()
@Controller()
export class HealthController {
  constructor(@InjectDrizzle() private readonly db: NodePgDatabase) {}

  /** Liveness: the process is up. Never checks other services. */
  @Get('health')
  health() {
    return { status: 'ok' };
  }

  /** Readiness: this copy can do useful work. */
  @Get('ready')
  async ready() {
    try {
      await this.db.execute(sql`SELECT 1`);
    } catch {
      throw new ServiceUnavailableException('The database is unreachable');
    }
    return { status: 'ready' };
  }

  @Get('whoami')
  whoami(@Ip() clientIp: string) {
    return { instance: hostname(), clientIp };
  }
}
```

### Step 2: Set limits on the connection pool

A database can also be stuck: connected, but not answering. Without a limit, every request would wait for it forever, and so would `/ready`. In `api/src/app.module.ts`, replace the `connection` line inside `DrizzleModule.forRootAsync`:

```typescript
        connection: {
          connectionString: config.get('DATABASE_URL', { infer: true }),
          max: 10, // connections per copy of the API
          connectionTimeoutMillis: 2000,
          query_timeout: 3000,
        },
```

A request now waits at most two seconds for a connection and three seconds for an answer. Every query in this app needs a few milliseconds, so three seconds means something is wrong.

### Step 3: Trust the proxy

In `api/src/main.ts`, replace the line that creates the app:

```typescript
// Believe the proxy that talks to us directly (hop 0), and nothing further back.
const adapter = new NodeAdapter({ trustProxy: (_address, hop) => hop === 0 });
const app = await NestFactory.create<NestNodeApplication>(AppModule, adapter);
```

A client that sends its own `X-Forwarded-For` header can’t fool the API, because nginx adds the real address after it, and the API only believes the last one.

This is only safe when nobody can reach the API except through the proxy. Step 5 makes sure of that by no longer publishing the API’s port.

### Step 4: Configure nginx

Create `infra/nginx/nginx.conf`:

```nginx
events {}

http {
  # Docker's own DNS server. Asking again every 5 seconds picks up a
  # container that came back with a new address.
  resolver 127.0.0.11 valid=5s;

  upstream api {
    zone api 64k;
    server api-1:3000 resolve max_fails=1 fail_timeout=10s;
    server api-2:3000 resolve max_fails=1 fail_timeout=10s;
  }

  server {
    listen 80;

    location / {
      proxy_pass http://api;
      proxy_connect_timeout 1s;

      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
    }
  }
}
```

Line by line:

- **`upstream api`** lists the two copies. After one failure (`max_fails=1`), nginx skips a copy for 10 seconds (`fail_timeout`) before trying it again.
- **`resolve`** makes nginx look the names up again while it runs. Without it, nginx looks them up once at startup, and refuses to start if a copy is missing. `zone` is the shared memory this needs.
- **`proxy_connect_timeout 1s`** gives up quickly on a copy that doesn’t answer. nginx then tries the other copy by itself, so the client only notices a short delay.
- **`proxy_set_header`** passes on what the API would otherwise lose: the host name the client asked for, its address, and whether it used HTTPS.

nginx is careful about retries. If a copy accepted a `POST` and then died, nginx doesn’t send it to the other copy, because the note may already have been created. A `GET` is always safe to repeat.

### Step 5: Run two copies behind nginx

Replace `docker-compose.yml`:

```yaml
# Shared by both API copies.
x-api: &api
  build: ./api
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

services:
  nginx:
    image: nginx:1.30-alpine
    ports:
      - "3000:80"
    volumes:
      - ./infra/nginx/nginx.conf:/etc/nginx/nginx.conf:ro
    depends_on:
      api-1:
        condition: service_healthy
      api-2:
        condition: service_healthy
    restart: unless-stopped

  api-1:
    <<: *api
    hostname: api-1

  api-2:
    <<: *api
    hostname: api-2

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

volumes:
  db-data:
  ministack-data:
```

- `x-api: &api` defines a block once and gives it a name, and `<<: *api` pastes it in. Compose ignores top-level keys that start with `x-`.
- Only nginx has a public port now, still 3000 on your laptop, so your commands don’t change. The API copies can only be reached inside the Compose network.
- `hostname` is what `/whoami` prints.
- `migrate` still runs once, before either copy starts. If each copy ran the migrations itself, two of them would try to change the same tables at the same moment.

### Step 6: Run it and save your work

The old `api` service no longer exists, so tell Compose to remove its container:

```bash
docker compose up --build --remove-orphans
```

When the Checkpoint passes:

```bash
git add .
git commit -m "Stage 4: two API copies behind nginx"
git tag stage-4
git push origin main
git push origin stage-4
```

From now on, nginx uses port 3000 while Docker is running. To use `npm run start:dev`, stop nginx first with `docker compose stop nginx`.

## Checkpoint

Run these in one terminal, in Git Bash or WSL on Windows.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }

# 1. The copies take turns
for i in 1 2 3 4; do curl -s $API/whoami; echo; done

# 2. A client can't fake its address
curl -s $API/whoami -H "X-Forwarded-For: 1.2.3.4"; echo

# 3. One sign-in works on both copies, and so does its refresh token
TOKENS=$(curl -s -X POST $API/auth/sign-up -H "$JSON" \
  -d "{\"email\":\"lb$(date +%s)@example.com\",\"password\":\"correct horse battery\"}")
AUTH="Authorization: Bearer $(echo "$TOKENS" | field accessToken)"
for i in 1 2 3 4; do curl -s -o /dev/null -w "%{http_code} " $API/me -H "$AUTH"; done; echo
for i in 1 2 3; do
  REFRESH=$(echo "$TOKENS" | field refreshToken)
  TOKENS=$(curl -s -X POST $API/auth/token/refresh -H "$JSON" -d "{\"refreshToken\":\"$REFRESH\"}")
  echo "$TOKENS" | cut -c 1-40
done

# 4. Stop a copy while requests keep coming
docker compose stop api-2
for i in $(seq 20); do curl -s -o /dev/null -w "%{http_code} " $API/whoami; done; echo
curl -s $API/whoami; echo

# 5. Bring it back
docker compose up -d --wait api-2
sleep 11
for i in 1 2 3 4; do curl -s $API/whoami; echo; done

# 6. The bug: guess a password 12 times
for i in $(seq 12); do
  curl -s -o /dev/null -w "%{http_code} " -X POST $API/auth/token -H "$JSON" \
    -d '{"email":"victim@example.com","password":"a wrong guess"}'
done; echo

# 7. Liveness and readiness disagree when the database is down
docker compose stop db
curl -s $API/health; echo
curl -s $API/ready; echo
docker compose start db
```

You are done with Stage 4 when every item below is true:

- [ ] `/whoami` switches between `api-1` and `api-2`
- [ ] The faked address `1.2.3.4` never appears as `clientIp`
- [ ] The same access token returns `200` every time, and all three refreshes return new tokens, whichever copy answers
- [ ] With `api-2` stopped, all twenty requests return `200`
- [ ] After it returns, `api-2` answers requests again
- [ ] Step 6 shows ten `401`s before the first `429`, although the limit is five, and you can explain why (see below)
- [ ] With the database stopped, `/health` returns `ok` while `/ready` returns `503`
- [ ] Your work is committed and tagged `stage-4`

### What step 6 shows

Each copy counts in its own memory. nginx takes turns, so each copy sees only every second guess, and allows five of its own. The real limit is now five times the number of copies. Nothing in the logs looks wrong, and the more successful your app gets, the weaker its protection becomes.

The refresh tokens don’t have this problem, because you put them in Postgres in Stage 2. Had they stayed in memory, users would be signed out at random, whenever a refresh reached the copy that had never seen their token.

One tempting fix is **sticky sessions**, where the load balancer always sends the same client to the same copy. It hides the problem until a copy restarts, or until an attacker uses more than one address. The proper fix is to keep the counters in a store that both copies share. Postgres could do it, but it would mean a write to disk on every single request. Stage 5 uses a store made for exactly this.

## Break it on purpose

1. **Kill a copy instead of stopping it.** Send requests in a loop with `while true; do curl -s -o /dev/null -w "%{http_code} " localhost:3000/whoami; done`, and run `docker compose kill api-1` in another terminal. You should see no errors, because nginx moves on to the other copy. Start it again with `docker compose up -d`.
2. **Freeze a copy.** Run `docker compose pause api-1`. The container still exists but answers nothing, like an overloaded server. Send some `/whoami` requests: most are quick, but one takes about a minute, or fails. Connecting still works, so `proxy_connect_timeout` doesn’t help, and nginx waits for its 60-second read timeout. Undo it with `docker compose unpause api-1`. An active health check, as on AWS, would notice the frozen copy without a user having to wait.
3. **Freeze the database.** Run `docker compose pause db`, then `curl -w " %{time_total}s\n" localhost:3000/ready`. You get a `503` after two or three seconds, thanks to the limits from Step 2. Without them, it would hang. Undo it with `docker compose unpause db`.
4. **Run out of connections.** Add `command: postgres -c max_connections=12` to the `db` service and run `docker compose up -d`. Then let twelve sleeping sessions take every place for 20 seconds:

   ```bash
   docker compose exec -d db sh -c \
     'for i in $(seq 12); do psql -U notes -c "select pg_sleep(20)" & done; wait'
   curl -s -w " %{http_code}\n" localhost:3000/ready
   ```

   The database is healthy, but `/ready` returns `503`, and `docker compose logs db` says `sorry, too many clients already`. After 20 seconds it recovers. Two copies of your API can open twenty connections, so with this setting, enough traffic would do the same. Remove the line and run `docker compose up -d` again.
5. **Stop both copies.** With `docker compose stop api-1 api-2`, nginx answers `502 Bad Gateway`, or `504 Gateway Time-out` if it is still trying the old addresses. Both mean “the proxy is fine, but the server behind it isn’t”. You will see them on AWS too.
6. **Trust everyone.** Change `trustProxy` to `true` and rebuild. Repeat the faked-address request, and `clientIp` is now `1.2.3.4`. An attacker could use a new address on every request and slip past every limit. Undo the change.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `port is already allocated` for port 3000 | The old `api` container or `npm run start:dev` is still running | Run `docker compose up -d --remove-orphans`, and stop the dev server |
| `502 Bad Gateway` or `504 Gateway Time-out` | Both API copies are down or still starting | Check `docker compose ps`, then `docker compose logs api-1` |
| `/whoami` always shows the same copy | The other one failed less than 10 seconds ago, or isn’t running | Wait 10 seconds and check `docker compose ps` |
| nginx exits with `host not found in upstream` | `resolve` is missing from a `server` line | Recheck Step 4 |
| nginx exits with `invalid parameter "resolve"` | The nginx version is older than 1.27.3 | Use the `nginx:1.30-alpine` image |
| `clientIp` is a `172.x` address | On your laptop, that is Docker’s own gateway, which is correct here | Nothing to fix |
| Changes to `nginx.conf` have no effect | nginx reads its settings only at startup | Run `docker compose restart nginx` |
| Half of your requests return `401` | The copies have different values for `JWT_SECRET` | Both must read the same `api/.env` |

When this stage works, move on to [Stage 5](stage-5-redis.md).

---

[Back to the overview](README.md)
