# Notes app: learn Postgres, Redis, Kafka and AWS step by step

Exported from the Claude Doc on Dec 28, 2026.

## Lessons

1. [Stage 1: Notes API and Postgres in containers](stage-1-api-in-a-container.md)
2. [Stage 2: Multiple users](stage-2-multiple-users.md) (not updated yet)
3. [Stage 3: Object storage with MinIO](stage-3-object-storage.md) (not updated yet)
4. [Stage 4: Load balancing with nginx](stage-4-load-balancing.md) (not updated yet)
5. [Stage 5: Redis caching](stage-5-redis.md) (not updated yet)
6. [Stage 6: Kafka events](stage-6-kafka.md) (not updated yet)
7. [Stage 7: Sharing notes (optional)](stage-7-sharing.md) (not updated yet)
8. [Stage 8: Migrate to AWS](stage-8-migrate-to-aws.md) (not updated yet)

**The guide is moving to Postgres, one lesson at a time.** The rest of this page describes the new plan. Lessons marked “not updated yet” still build on the old Stage 1, which had no database and used Express. Read them for their concepts, but don’t follow their steps: some would overwrite the code you wrote in Stage 1.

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

The finished app is a REST API where users sign up, log in, and manage their own private notes. It runs as two API servers behind a load balancer, keeps users and notes in PostgreSQL and attached files in S3-style object storage, caches with Redis, and publishes events to Kafka for a separate stats service.

| Stage | What you add | What you learn | Runs on |
| --- | --- | --- | --- |
| 1 | Notes API and Postgres in containers | NestJS, SQL basics, migrations, Docker, Docker Compose | Laptop |
| 2 | Sign-up, login, private notes | Password hashing, JWT, authorization, rate limits, tests | Laptop |
| 3 | File attachments in MinIO | S3 API, presigned URLs, what belongs in a database and what doesn’t | Laptop |
| 4 | Two API copies behind nginx | Load balancing, health checks, stateless apps, database connection limits | Laptop |
| 5 | Redis | Caching, invalidation, rate limits shared by both copies | Laptop |
| 6 | Kafka and a stats consumer | Topics, partitions, producers, consumers | Laptop |
| 7 | Sharing notes (optional) | Permission rules in your own code, database transactions | Laptop |
| 8 | Move everything to AWS | IAM, EC2, RDS, S3, ALB, private networking, backups | AWS |

The backend uses NestJS because its modules, decorators and dependency injection work the same way as Angular, so most of your effort goes into the new infrastructure rather than a new framework.

## Prerequisites

You need TypeScript basics (which you have from Angular) and comfort running commands in a terminal. If you have never written SQL, spend an hour on `SELECT`, `INSERT`, `UPDATE` and `DELETE` first, for example with the [PostgreSQL tutorial](https://www.postgresql.org/docs/current/tutorial.html). Install these before Stage 1:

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
    api1 --> db["db (Postgres)<br/>AWS: Amazon RDS"]
    api1 --> minio["minio (attached files)<br/>AWS: Amazon S3"]
    api1 --> redis["redis (cache)<br/>AWS: ElastiCache or EC2"]
    api1 --> kafka["kafka (events)<br/>AWS: EC2 or Amazon MSK"]
    api2 --> db
    api2 --> minio
    api2 --> redis
    api2 --> kafka
    kafka -->|note events| consumer["stats-consumer<br/>AWS: EC2 instance"]
```

Each box shows the container you run locally and what replaces it on AWS in Stage 8.

Requests pass through nginx to either API copy. Both copies share Postgres, MinIO, Redis and Kafka, and the stats consumer reads Kafka events on its own, so the API never waits for it.

## Companion reading: the official NestJS tutorial

The NestJS docs include a tutorial, [Build a REST API with JWT authentication](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication), that builds the same notes API, from one file to a deployable app. This guide uses its tools: Zod schemas for validation, Nest’s Node adapter, and PostgreSQL through Drizzle. It spreads the tutorial over several stages, so that you meet each part when you need it, and adds what the tutorial leaves out: Docker, object storage, load balancing, Kafka and AWS.

Some of these packages are very new. `@nestjs/drizzle` is at version 0.0.2, and Drizzle itself is a release candidate, so expect small changes when you upgrade. The committed `package-lock.json` keeps your versions fixed until you choose to.

Each section of the tutorial fits a stage of this guide:

| Tutorial section | Stage | How it fits |
| --- | --- | --- |
| Start with one file | 1 | Your first version of the API, with notes in memory. |
| Store notes in PostgreSQL | 1 | The same API with a database. Stage 1 then puts both in containers. |
| Sign users in with JWTs | 2 | Uses the `@nestjs/authentication` package. The lesson explains what it does for you, and you write its refresh token store yourself. |
| Rate-limit sign-in | 2 and 5 | Counts in memory at first. Two copies in Stage 4 each keep their own count, and Stage 5 fixes that with Redis. |
| Set security headers and CORS | 2 | Needed once an Angular app calls the API from a browser. |
| Describe the API with OpenAPI | 2 (optional) | Swagger UI lets you test with a token from the browser instead of `curl`. |
| Test it | 2 | End-to-end tests that need no database server. |
| Add health checks | 4 and 8 | Separate liveness and readiness checks, which nginx and the AWS load balancer use to stop sending traffic to an unhealthy copy. |
| Log in JSON | 8 | Structured logs with passwords and tokens masked, collected by CloudWatch on AWS. |
| Production checklist | 8 | Production mode, secrets in a secret store, migrations as a release step, and trusting the load balancer’s forwarded address. |

Each stage lesson has a “Read alongside” note pointing to the right section.
