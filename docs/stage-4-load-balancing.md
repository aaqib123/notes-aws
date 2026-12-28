# Stage 4: Load balancing with nginx

**Goal:** two copies of the API run behind a load balancer, and stopping one does not take the app down.

This lesson will cover:

- Running two API replicas in Docker Compose
- Configuring nginx to spread requests and check health
- A `/whoami` endpoint to see which copy answered
- Why JWT tokens keep users logged in across copies

**Read alongside:** the tutorial’s “Add health checks” section, which separates a liveness check from a readiness check. With two copies running, anything kept in memory breaks: refresh tokens and rate-limit counters exist only in the copy that created them. Seeing that happen is part of this stage, and Stage 5 fixes it. Behind nginx, the tutorial’s note about trusting the proxy matters too, so rate limits see the client’s address rather than nginx’s.

The full lesson is written once you finish the stages before it.

---

[Back to the overview](README.md)
