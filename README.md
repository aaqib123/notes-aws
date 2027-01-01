# notes-aws

A learning monorepo: a multi-user notes API, built one technology at a time to learn NestJS, Postgres, Docker, Redis, Kafka and AWS (IAM, EC2, RDS, S3 and load balancers).

Stages 1 to 7 run entirely on a laptop in Docker containers. Stage 8 moves the finished app to AWS.

## Guide

Start with the [guide overview](docs/README.md), then work through the lessons in order.

## Progress

- [ ] [Stage 1: Notes API and Postgres in containers](docs/stage-1-api-in-a-container.md)
- [ ] [Stage 2: Multiple users](docs/stage-2-multiple-users.md)
- [ ] [Stage 3: File attachments in S3 storage](docs/stage-3-object-storage.md)
- [ ] [Stage 4: Load balancing with nginx](docs/stage-4-load-balancing.md)
- [ ] [Stage 5: Redis caching and shared limits](docs/stage-5-redis.md)
- [ ] [Stage 6: Kafka events](docs/stage-6-kafka.md)
- [ ] [Stage 7: Sharing notes (optional)](docs/stage-7-sharing.md)
- [ ] [Stage 8: Migrate to AWS](docs/stage-8-migrate-to-aws.md)

Each finished stage is tagged in git (`stage-1`, `stage-2`, and so on), so `git diff stage-1 stage-2` shows exactly what a stage changed.

## Repository layout

```
notes-aws/
├── docker-compose.yml      ← runs every service locally
├── docs/                   ← the step-by-step guide
├── api/                    ← NestJS notes API (Stage 1)
├── notes-ui/               ← minimal Angular client for the API
├── infra/
│   ├── nginx/              ← load balancer config (Stage 4)
│   └── aws/                ← AWS setup (Stage 8)
├── stats-consumer/         ← Kafka consumer service (Stage 6)
├── packages/
│   └── events/             ← event types shared by api and stats-consumer (Stage 6)
└── journal/                ← notes on what each stage taught me
```
