# Stage 6: Kafka events

**Goal:** every note change becomes an event, and a separate stats service reacts to it without the API knowing.

This lesson will cover:

- Adding a Kafka container in KRaft mode (no ZooKeeper)
- Publishing events keyed by user ID
- Building the `stats-consumer` service
- Topics, partitions, consumer groups and catching up after downtime

The full lesson is written once you finish the stages before it.

---

[Back to the overview](README.md)
