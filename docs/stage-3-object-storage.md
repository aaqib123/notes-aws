# Stage 3: Object storage with MinIO

**Goal:** notes and users survive restarts because they live in S3-compatible storage instead of the API’s memory.

This lesson will cover:

- Adding a MinIO container to Docker Compose
- Using the AWS SDK for JavaScript to read and write objects
- Storing notes at `notes/<userId>/<noteId>.json` and users at `users/<username>.json`
- Why the access keys you use locally become an IAM role on AWS

**Read alongside:** the tutorial’s “Store notes in PostgreSQL” section takes a different path, a database instead of object storage. This guide uses MinIO so you learn the S3 API you will use on AWS; adding PostgreSQL afterwards makes a good extra stage. The tutorial’s rule that only one repository class ever sees password hashes applies here too.

The full lesson is written once you finish the stages before it.

---

[Back to the overview](README.md)
