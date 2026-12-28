# Stage 5: Redis caching

**Goal:** repeat requests get faster, and each user is rate limited, with both API copies sharing the same Redis.

This lesson will cover:

- Adding a Redis container and connecting from NestJS
- Caching each user’s note list under `notes:<userId>`
- Clearing the cache when a note changes
- Per-user rate limiting

**Read alongside:** the tutorial’s “Rate-limit sign-in” section and its refresh token store. This stage applies both with Redis: a Redis-backed refresh token store and shared rate-limit storage, so both API copies agree on who is signed in and how many attempts are left.

The full lesson is written once you finish the stages before it.

---

[Back to the overview](README.md)
