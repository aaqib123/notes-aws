# Notes app: learn AWS, Redis and Kafka step by step

Exported from the Claude Doc on Dec 28, 2026.

## Lessons

1. [Stage 1: Notes API in a container](stage-1-api-in-a-container.md)
2. [Stage 2: Multiple users](stage-2-multiple-users.md)
3. [Stage 3: Object storage with MinIO](stage-3-object-storage.md)
4. [Stage 4: Load balancing with nginx](stage-4-load-balancing.md)
5. [Stage 5: Redis caching](stage-5-redis.md)
6. [Stage 6: Kafka events](stage-6-kafka.md)
7. [Stage 7: Sharing notes (optional)](stage-7-sharing.md)
8. [Stage 8: Migrate to AWS](stage-8-migrate-to-aws.md)

## How to use this guide

You will build one app, a multi-user notes API, and grow it one technology at a time. Each stage has its own lesson file and ends with a working app, so you can stop at any stage and still have something that runs.

Stages 1 to 7 run entirely on your laptop in Docker containers, so they cost nothing and are easy to reset. Stage 8 moves the finished app to AWS, one piece at a time.

Every lesson follows the same layout:

- **Goal**: what the stage adds and why it matters.
- **Concepts**: the new ideas, explained before you touch code.
- **Steps**: numbered instructions with complete code and commands.
- **Checkpoint**: how to prove the stage works before moving on.
- **Break it on purpose**: small experiments that show how things fail.
- **Troubleshooting**: common errors and their fixes.

Work through the steps in order, and commit to git at the end of each stage (`git tag stage-1`, `stage-2`, and so on) so you can always return to a working version.

## What you will build

The finished app is a REST API where users sign up, log in, and manage their own private notes. It runs as two API servers behind a load balancer, stores notes in S3-style object storage, caches with Redis, and publishes events to Kafka for a separate stats service.

| Stage | What you add | What you learn | Runs on |
| --- | --- | --- | --- |
| 1 | Notes API in a container | NestJS, Docker, Docker Compose | Laptop |
| 2 | Sign-up, login, private notes | Password hashing, JWT, authorization | Laptop |
| 3 | MinIO object storage | S3 API, keeping data outside the app | Laptop |
| 4 | Two API copies behind nginx | Load balancing, health checks, stateless apps | Laptop |
| 5 | Redis | Caching, invalidation, rate limiting | Laptop |
| 6 | Kafka and a stats consumer | Topics, partitions, producers, consumers | Laptop |
| 7 | Sharing notes (optional) | Permission rules in your own code | Laptop |
| 8 | Move everything to AWS | IAM, EC2, S3, ALB, ElastiCache, Kafka on AWS | AWS |

The backend uses NestJS because its modules, decorators and dependency injection work the same way as Angular, so most of your effort goes into the new infrastructure rather than a new framework.

## Prerequisites

You need TypeScript basics (which you have from Angular) and comfort running commands in a terminal. Install these before Stage 1:

| Tool | Why you need it | Check it works |
| --- | --- | --- |
| Node.js (current LTS) | Runs the NestJS API | `node -v` |
| Docker Desktop (or Docker Engine + Compose) | Runs every service in containers | `docker compose version` |
| Git | Saves each stage | `git --version` |
| Postman, Insomnia or `curl` | Calls the API while you build it | `curl --version` |
| A code editor (VS Code works well) | Editing code | Opens your project folder |

You do not need an AWS account until Stage 8. Give Docker at least 4 GB of memory in its settings, because Kafka in Stage 6 is the heaviest container.

## Repository layout

Everything lives in one monorepo, [aaqib123/notes-aws](https://github.com/aaqib123/notes-aws). Each service gets its own top-level folder with its own `package.json` and Dockerfile, and one Compose file at the root runs them all together. This is how the repo looks by the end of Stage 8:

```
notes-aws/
├── README.md
├── .gitignore
├── docker-compose.yml      ← runs every service locally (Stage 1 onwards)
├── api/                    ← NestJS notes API (Stage 1)
├── infra/
│   ├── nginx/              ← load balancer config (Stage 4)
│   └── aws/                ← AWS setup scripts or infrastructure code (Stage 8)
├── stats-consumer/         ← Kafka consumer service (Stage 6)
├── packages/
│   └── events/             ← event types shared by api and stats-consumer (Stage 6)
└── journal/                ← your own notes on what each stage taught you
```

A monorepo pays off in Stage 6: the API and the stats consumer share one definition of each event, so a change to an event’s shape is one commit that updates both sides. Tag the repo at the end of every stage (`stage-1`, `stage-2` and so on), so `git diff stage-4 stage-5` shows exactly what adding Redis changed.

## Final architecture

```mermaid
flowchart TD
    client["Client<br/>curl or Postman"] -->|HTTP requests| nginx["nginx (load balancer)<br/>AWS: Application Load Balancer"]
    nginx -->|spreads requests| api1["api (copy 1)<br/>AWS: EC2 instance"]
    nginx -->|spreads requests| api2["api (copy 2)<br/>AWS: EC2 instance"]
    api1 --> minio["minio (storage)<br/>AWS: Amazon S3"]
    api1 --> redis["redis (cache)<br/>AWS: ElastiCache or EC2"]
    api1 --> kafka["kafka (events)<br/>AWS: EC2 or Amazon MSK"]
    api2 --> minio
    api2 --> redis
    api2 --> kafka
    kafka -->|note events| consumer["stats-consumer<br/>AWS: EC2 instance"]
```

Each box shows the container you run locally and what replaces it on AWS in Stage 8.

Requests pass through nginx to either API copy. Both copies share MinIO, Redis and Kafka, and the stats consumer reads Kafka events on its own, so the API never waits for it.

## Companion reading: the official NestJS tutorial

The NestJS docs include a tutorial, [Build a REST API with JWT authentication](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication), that builds almost the same notes API, from one file to a deployable app. It uses newer Nest tools than Stage 1: Zod schemas for validation, Nest’s Node adapter instead of Express, PostgreSQL through Drizzle, and the `@nestjs/authentication` package. It needs Node.js 22 or later.

Each section of the tutorial fits a stage of this guide:

| Tutorial section | Stage | How it fits |
| --- | --- | --- |
| Start with one file | 1 | The same notes API in one file, validated with Zod. Compare it with Stage 1’s DTO classes. |
| Store notes in PostgreSQL | 3 (optional extra) | This guide uses MinIO to learn the S3 API. A database is a good extra stage afterwards, since a real app keeps users there. |
| Sign users in with JWTs | 2 | Stage 2 builds the same features by hand with @nestjs/jwt, so you see how each works; the tutorial shows the packaged version, which is the better choice for a real product. |
| Set security headers and CORS | 2 | Needed once an Angular app calls the API from a browser. |
| Describe the API with OpenAPI | 2 onwards | Swagger UI lets you test with a token from the browser instead of `curl`. |
| Add health checks | 4 and 8 | Separate liveness and readiness checks, which nginx and the AWS load balancer use to stop sending traffic to an unhealthy copy. |
| Rate-limit sign-in | 5 | Limits per IP address and per account. Stage 5 moves the counters to Redis so both API copies share them. |
| Log in JSON | 8 | Structured logs with passwords and tokens masked, collected by CloudWatch on AWS. |
| Test it | Any | End-to-end tests that need no database server. |
| Production checklist | 8 | Production mode, the JWT secret in a secret store, shared rate-limit storage, and trusting the load balancer’s forwarded address. |

Each stage lesson has a “Read alongside” note pointing to the right section.
