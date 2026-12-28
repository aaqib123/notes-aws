# Stage 2: Multiple users

**Goal:** users sign up and log in, and each user sees only their own notes.

This lesson will cover:

- Hashing passwords, and verifying them without revealing which emails have accounts
- Short-lived JWT access tokens, plus refresh tokens that rotate on every use
- A global guard that protects every route, with sign-up and sign-in marked public
- Scoping every note query to its owner, so another user’s note returns 404
- Security headers and CORS, so an Angular app in the browser can call the API safely

**Read alongside:** the “Sign users in with JWTs” and “Set security headers and CORS” sections of the [official NestJS tutorial](https://docs.nestjs.com/tutorials/rest-api-jwt-authentication). This lesson follows their approach with the `@nestjs/authentication` package, keeping refresh tokens in memory until Stage 5 gives them a proper store.

The full lesson is written once you finish Stage 1. 

---

[Back to the overview](README.md)
