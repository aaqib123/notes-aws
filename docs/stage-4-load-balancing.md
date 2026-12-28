# Stage 4: Load balancing with nginx

## Goal

By the end of this stage, two copies of the API run behind a load balancer, and stopping one of them does not take the app down. You will also see what breaks when copies keep things in their own memory, which is the problem Stage 5 solves. Expect this stage to take two to three hours.

### Read alongside

The “Add health checks” section of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication) separates a liveness check from a readiness check, as this lesson does. Its note about trusting the proxy matters from now on too, because every request reaches the API through nginx.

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
| Users and notes | MinIO, since Stage 3 | Yes, both copies read the same storage |
| Access tokens | Nowhere: the signature is checked with the shared secret | Yes, either copy can verify a token |
| Refresh tokens | The memory of the copy that created them | **No** |

The last row is a real bug, and this stage lets you watch it happen.

### Liveness and readiness

“Is it healthy?” is really two questions:

- **Liveness**: is the process running and answering? If not, restart it. `/health` answers this.
- **Readiness**: can it do useful work right now? If not, stop sending it requests, but don’t restart it. The new `/ready` answers this by checking that storage is reachable.

Mixing them up causes trouble. If the liveness check failed whenever MinIO was down, Docker or AWS would keep restarting perfectly good API copies, which can’t fix MinIO.

### Passive and active health checks

The free version of nginx uses **passive** checks: it learns that a copy is down when a real request to it fails, retries that request on the other copy, and avoids the failed one for a while. AWS’s load balancer uses **active** checks: it calls a health URL every few seconds, and stops sending traffic to copies that fail it. You will point it at `/ready` in Stage 8.

### Who is calling?

From the API’s point of view, every request now comes from nginx. nginx therefore adds an `X-Forwarded-For` header holding the client’s address. Anyone can send that header, though, so the API must only believe it when it comes from a proxy it trusts. Stage 5 needs the real address to limit login attempts.

## Steps

All paths are relative to `notes-aws/`. Start from your finished, tagged Stage 3.

### Step 1: Add the readiness and whoami endpoints

Replace `api/src/app.controller.ts`. `/whoami` shows which copy answered and which client address it saw. It exists for learning; you wouldn’t publish it in a real product.

```typescript
import { Controller, Get, Ip, ServiceUnavailableException } from '@nestjs/common';
import { hostname } from 'node:os';
import { Public } from './auth/decorators/public.decorator.js';
import { StorageService } from './storage/storage.service.js';

@Public()
@Controller()
export class AppController {
  constructor(private readonly storage: StorageService) {}

  /** Liveness: the process is up. Never checks other services. */
  @Get('health')
  health() {
    return { status: 'ok' };
  }

  /** Readiness: this copy can do useful work. */
  @Get('ready')
  async ready() {
    try {
      await this.storage.check();
    } catch {
      throw new ServiceUnavailableException('Storage is unreachable');
    }
    return { status: 'ready' };
  }

  @Get('whoami')
  whoami(@Ip() clientIp: string) {
    return { instance: hostname(), clientIp };
  }
}
```

Replace `api/src/app.module.ts`, which now imports the storage module for the readiness check:

```typescript
import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AuthModule } from './auth/auth.module.js';
import { NotesModule } from './notes/notes.module.js';
import { StorageModule } from './storage/storage.module.js';
import { UsersModule } from './users/users.module.js';

@Module({
  imports: [StorageModule, UsersModule, AuthModule, NotesModule],
  controllers: [AppController],
})
export class AppModule {}
```

### Step 2: Give up on slow storage sooner

When you stopped MinIO in Stage 3, each request hung for several seconds before failing. That is a problem for a readiness check, which should answer quickly. In `storageConfig()` in `api/src/config.ts`, change the first line to set limits:

```typescript
  const config: S3ClientConfig = {
    region: required('S3_REGION'),
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 1000, requestTimeout: 5000 },
  };
```

A call now gets one retry instead of two, one second to connect, and five seconds to answer.

### Step 3: Trust the proxy

Replace `api/src/main.ts`. `trust proxy` set to `1` means “believe the last proxy in front of me, and nothing further back”. A client that sends its own `X-Forwarded-For` header can’t fool the API, because nginx appends the real address after it.

```typescript
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { corsOrigins } from './config.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set('trust proxy', 1);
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

- `x-api: &api` defines a block once and gives it a name, and `<<: *api` pastes it in. Compose ignores top-level keys that start with `x-`.
- Only nginx has a public port now, still 3000 on your laptop, so your commands don’t change. The API copies can only be reached inside the Compose network.
- `hostname` is what `/whoami` prints.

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

## Checkpoint

Run these in Git Bash or WSL on Windows.

```bash
API=http://localhost:3000
JSON="Content-Type: application/json"
field() { node -pe "JSON.parse(require('fs').readFileSync(0)).$1"; }
login() { curl -s -X POST $API/auth/login -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}'; }

# 1. The copies take turns
for i in 1 2 3 4; do curl -s $API/whoami; echo; done

# 2. A client can't fake its address
curl -s $API/whoami -H "X-Forwarded-For: 1.2.3.4"; echo

# 3. One token works on both copies
curl -s -o /dev/null -X POST $API/auth/sign-up -H "$JSON" \
  -d '{"email":"ada@example.com","password":"correct horse battery"}'
ADA=$(login | field accessToken)
for i in 1 2 3 4; do
  curl -s -o /dev/null -w "%{http_code} " $API/me -H "Authorization: Bearer $ADA"
done; echo

# 4. Stop a copy while requests keep coming
docker compose stop api-2
for i in $(seq 20); do curl -s -o /dev/null -w "%{http_code} " $API/whoami; done; echo
curl -s $API/whoami; echo

# 5. Bring it back
docker compose up -d --wait api-2
sleep 11
for i in 1 2 3 4; do curl -s $API/whoami; echo; done

# 6. The bug: log in on one copy, refresh on the other
refresh() { curl -s -X POST $API/auth/refresh -H "$JSON" -d "{\"refreshToken\":\"$1\"}"; }
for i in 1 2 3; do
  REFRESH=$(login | field refreshToken)
  refresh $REFRESH | cut -c 1-60
done

# ...then again, with one request in between, so both land on the same copy
for i in 1 2 3; do
  REFRESH=$(login | field refreshToken)
  curl -s -o /dev/null $API/whoami
  refresh $REFRESH | cut -c 1-60
done

# 7. Liveness and readiness disagree when storage is down
docker compose stop minio
curl -s $API/health; echo
curl -s $API/ready; echo
docker compose start minio
```

You are done with Stage 4 when every item below is true:

- [ ] `/whoami` switches between `api-1` and `api-2`
- [ ] The faked address `1.2.3.4` never appears as `clientIp`
- [ ] The same token returns `200` every time, whichever copy answers
- [ ] With `api-2` stopped, all twenty requests return `200`
- [ ] After it returns, `api-2` answers requests again
- [ ] With storage stopped, `/health` returns `ok` while `/ready` returns `503`
- [ ] In step 6, the first three refreshes fail with `Refresh token invalid` and the last three return new tokens, and you can explain why (see below)
- [ ] Your work is committed and tagged `stage-4`

### What step 6 shows

Logging in stores the refresh token in the memory of one copy. The copies take turns, so the very next request goes to the other one, which has never heard of that token and answers `401`. With one extra request in between, the refresh lands on the copy that issued the token, and it works. A real user would be signed out at random, with nothing in the logs but an ordinary “Refresh token invalid”.

One tempting fix is **sticky sessions**, where the load balancer always sends the same client to the same copy. It hides the problem, but everyone on a copy is still signed out when it restarts. The proper fix is to keep the tokens in a store both copies share, which is what Stage 5 does.

## Break it on purpose

1. **Kill a copy instead of stopping it.** Send requests in a loop with `while true; do curl -s -o /dev/null -w "%{http_code} " localhost:3000/whoami; done`, and run `docker compose kill api-1` in another terminal. You should see no errors, because nginx moves on to the other copy. Start it again with `docker compose up -d`.
2. **Freeze a copy.** Run `docker compose pause api-1`. The container still exists but answers nothing, like an overloaded server. Send some `/whoami` requests: most are quick, but one takes about a minute, or fails. Connecting still works, so `proxy_connect_timeout` doesn’t help, and nginx waits for its 60-second read timeout. Undo it with `docker compose unpause api-1`. An active health check, as on AWS, would notice the frozen copy without a user having to wait.
3. **Stop both copies.** With `docker compose stop api-1 api-2`, nginx answers `502 Bad Gateway`. That error always means “the proxy is fine, but the server behind it isn’t”. You will see it on AWS too.
4. **Trust everyone.** Change `trust proxy` to `true` and rebuild. Repeat the faked-address request, and `clientIp` is now `1.2.3.4`. An attacker could use a new address on every request and slip past any per-address limit. Revert the change.
5. **Give one copy a different secret.** Add `environment: ["PORT=3000", "S3_ENDPOINT=http://minio:9000", "JWT_SECRET=another-secret-that-is-long-enough"]` under `api-2` and run `docker compose up -d`. Half of your requests now return `401`. All copies must share the same secret. Remove the line again.

## Troubleshooting

| Problem | Likely cause | Fix |
| --- | --- | --- |
| `port is already allocated` for port 3000 | The old `api` container is still running | Run `docker compose up -d --remove-orphans` |
| `502 Bad Gateway` | Both API copies are down or still starting | Check `docker compose ps`, then `docker compose logs api-1` |
| `/whoami` always shows the same copy | The other one failed less than 10 seconds ago, or isn’t running | Wait 10 seconds and check `docker compose ps` |
| nginx exits with `host not found in upstream` | `resolve` is missing from a `server` line | Recheck Step 4 |
| nginx exits with `invalid parameter "resolve"` | The nginx version is older than 1.27.3 | Use the `nginx:1.30-alpine` image |
| `clientIp` is a `172.x` address | On your laptop, that is Docker’s own gateway, which is correct here | Nothing to fix |
| Changes to `nginx.conf` have no effect | nginx reads its settings only at startup | Run `docker compose restart nginx` |
| Refreshing sometimes returns `401` | Refresh tokens are still in memory | Expected in this stage; Stage 5 fixes it |

When this stage works, move on to [Stage 5](stage-5-redis.md).

---

[Back to the overview](README.md)
