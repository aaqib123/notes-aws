# notes-ui

A minimal Angular client for the notes API: sign up, sign in, and create, edit and delete notes.

## Run it

Needs Node.js 22.22.3+, 24.15+ or 26+.

1. In `api/.env`, allow the UI's origin: `CORS_ORIGINS=http://localhost:4200`
2. From the repository root, start the API: `docker compose up -d --build`
3. In this folder:

```bash
npm install
npm start
```

Open <http://localhost:4200>. The API address is set in `src/app/config.ts`.

```bash
npm test
npm run build
```

Use `npm start` or `npx ng`: an older globally installed Angular CLI won't work.

## Route guards

The two guards are in `src/app/auth/auth.guards.ts`. They run before a route opens.

| | `authGuard` | `guestGuard` |
| --- | --- | --- |
| Protects | `/notes` | `/login` |
| Lets in | signed-in users | signed-out users |
| Turns away to | `/login` | `/notes` |
| Already has an access token | opens the page | redirects to `/notes` |
| Refresh succeeds | opens the page | redirects to `/notes` |
| No session (no refresh token, or the API rejects it) | redirects to `/login` | opens the page |
| Refresh fails for another reason (API down, `5xx`) | opens the page | opens the page |

Any other address redirects to `/notes`, so `authGuard` applies there too.

The access token is stored, so a page reload does not call the refresh endpoint. The guards only
check that a token exists, not that it is still valid: an expired one is refreshed on the first
`401`. When there is no access token, both guards first try to get one with the refresh token.

When the refresh fails because the API is unavailable, the session may still be valid.
`authGuard` therefore opens the notes page, which shows the error and a **Retry** button.

Guards only run on navigation. If the session ends while you are on the notes page, the
interceptor (`auth.interceptor.ts`) sends you to `/login` on the next request that gets a `401`.

Guards control what the UI shows, not who can read data. The API checks the access token on
every notes request.

## Tokens

- Both tokens are in `localStorage`, so a script injected into the page could read them.
- The app reads the access token through a signal in `src/app/auth/auth.service.ts`, which
  follows changes made by other tabs.
- A `401` triggers one refresh and one retry of the request.
- Refresh tokens are single-use, and reusing one ends the session. A Web Lock makes sure
  only one tab refreshes at a time.
- If a refresh response is lost (for example, the page reloads mid-request), you have to sign in again.
