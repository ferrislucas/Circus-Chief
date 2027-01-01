# Basic Authentication (`--auth` / `--auth-file`)

Circus Chief serves its HTTP API, WebSocket, and production frontend with no
authentication by default (local-first). Pass `--auth` to gate everything
behind HTTP Basic auth backed by an htpasswd-compatible credential file.

## Setup

```bash
# 1. Create the credential file (prompts for a password; bcrypt, cost 10-12).
#    Use htpasswd (Apache utils), or any tool that emits $2b$/$2y$ hashes.
htpasswd -cB ~/.circuschief/.htpasswd admin   # -c = create, omit to add users
chmod 600 ~/.circuschief/.htpasswd

# 2. Launch with auth enabled (uses the default file above)
circuschief --auth

# Custom path (implies --auth) — e.g. Docker volumes, shared config dirs
circuschief --auth-file /run/secrets/circuschief.htpasswd
```

File format: one `user:bcrypt-hash` line per user. Blank lines and `#`
comments are ignored. Multi-user works (one line each); there are no roles.
Only `$2b$`/`$2y$` hashes are accepted; any malformed line fails startup
rather than half-protecting the server.

Docker example:

```dockerfile
COPY circuschief.htpasswd /run/secrets/circuschief.htpasswd
CMD ["circuschief", "--host", "0.0.0.0", "--auth-file", "/run/secrets/circuschief.htpasswd"]
```

## Behavior

- **Off by default.** The file's presence alone does nothing; if it exists
  but no flag was given, the server logs a warning and serves open.
- **Fail-closed.** Flag given but the file is missing, unreadable, or
  malformed → the server exits 1 before opening the database or listening.
  It never silently serves open when auth was requested.
- **Coverage.** Every REST route, the `/ws` WebSocket upgrade (checked at
  upgrade time), and the production static frontend require credentials.
  Wrong password and unknown user get byte-identical `401`s.
- **Exemption.** `GET /api/server-info` stays open so `scripts/pw.sh` and
  worktree tooling can probe which server instance owns a port without
  knowing its auth state — but when auth is on, unauthenticated callers
  get only a minimal subset (`{ "authEnabled": true }`), never the
  machine-fingerprinting fields (`cwd`, `dbPath`, `schedulerRunning`,
  `e2eSpawnCaptureEnabled`, `automationStatus`). Authenticated callers
  (valid `Authorization` header, never challenged on this route) and
  auth-off servers get the full payload. Everything else is gated.
- **Rotation.** The file is watched: password/user changes apply without a
  restart (HTTP and WebSocket share the same loader). Turning auth on/off
  requires a relaunch. Disable by relaunching without the flag.
- **Frontend.** On a `401` the UI shows a login form. Credentials live in
  memory only (never `localStorage`); a reload re-prompts. Every REST
  call — including streaming-state hydration, the parallel `useApi`
  wrapper, and the startup settings probe — goes through one shared
  `authorizedFetch` helper that injects the stored header and funnels
  `401`s into the login gate. The WebSocket URL carries the credentials
  because `new WebSocket()` cannot set headers: the browser converts the
  URL userinfo into the upgrade request's `Authorization` header (the
  server authenticates that header at the upgrade gate; credentials never
  appear in `req.url`). This is the only WebSocket auth mechanism —
  verified in Chromium via Playwright; Safari/Firefox userinfo-in-WS-URL
  support is unverified, and on those browsers the socket may fail to
  connect after login. Note the password travels in the URL, so it can
  surface in devtools network logs and proxy logs; pair with TLS beyond
  localhost.
- **Permissions.** `chmod 600` the file; looser permissions log a warning.


## Agent REST calls

When Basic auth is enabled, the server also mints a process-lifetime random token at startup and stores it only in `process.env.CIRCUSCHIEF_AGENT_TOKEN`. Agent child processes inherit the environment. The system-prompt curl examples include `-H "Authorization: Bearer $CIRCUSCHIEF_AGENT_TOKEN"`, so the shell expands the token at runtime and the secret never appears in the prompt text. The middleware accepts either a valid Basic credential or a matching Bearer token. Restarting the server invalidates the token.

## Security notes

- **Pair with TLS beyond localhost.** Basic sends base64 (reversible)
  credentials with every request — visible to network sniffers without
  HTTPS. See `--ssl-cert`/`--self-signed` in the README.
- No rate limiting or lockout in v1: this is a single-user/small-team gate,
  not internet-facing login. Do not expose an authed server directly to the
  internet without a reverse proxy providing TLS (and ideally its own
  throttling).
