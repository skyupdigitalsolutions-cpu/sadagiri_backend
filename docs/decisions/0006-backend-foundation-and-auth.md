# 0006: Backend foundation and authentication

Date: 23 December 2026 · Status: accepted

## Context

`apps/api` had only the database layer. The first slice had to give every later module the same plumbing (config, errors, routing, auth) and let admin-web sign in against the real API. Development uses Supabase (PostgreSQL 17) and has no Redis yet.

## Decisions

**Routes come from the contract.** Modules add routes only through `ContractRouter` (`src/common/contract-router.ts`). A route whose method and path are not in `packages/contracts/src/endpoints.ts` makes the app refuse to start. Authentication and the role check are taken from the entry's `access`, so the server cannot drift from the registry and a route cannot be left unguarded by mistake. `test/routes.test.ts` probes every mounted route and lists every registry entry not yet built as `todo`. With `FC_REQUIRE_ALL_ENDPOINTS=1` those entries fail instead.

**Sessions: one row per device, rotated in place.** The refresh token is opaque (`<sessionId>.<32 random bytes>`), stored only as SHA-256 in `sessions.refresh_token_hash`, and rotated on each refresh with a compare-and-swap on the old hash. Because the token carries its session id, a token whose session is live but whose hash no longer matches is an already-rotated token being replayed. That revokes every session of the user. A replay within 10 s of the last rotation gets a 401 without mass revocation, so two browser tabs refreshing at once do not sign the user out everywhere. This needs no schema change and keeps reuse detection in PostgreSQL rather than Redis.

**Access tokens:** HS256 JWT, 15 min, with claims `sub`, `role` and `sid`. Ended sessions (logout, password change, reuse, later deactivation) go on `fc:session-blacklist:<sid>` for the token lifetime (spec §6 cache keys), and any open sockets of those sessions are disconnected. The stored reason picks the error code (`UNAUTHORIZED`, `ACCOUNT_DEACTIVATED` or `ACCESS_REVOKED`).

**Web cookie:** callers without `X-Platform` also get the refresh token as an `httpOnly`, `SameSite=Strict` cookie with `Path=/api/v1/auth` (`Secure` in production). Without "remember me" it is a browser-session cookie. The body still carries `refreshToken`, because `LoginResponse` requires it.

**Lockout:** 10 consecutive wrong passwords → `locked` for 30 minutes (spec §validation and test plan, matching errors.json). A successful sign-in resets the counter. Separate from the 5 requests/min/IP login rate limit (429). The password is not checked during a lock. Account status (pending, rejected, deactivated) is revealed only after a correct password.

**Password reset:** a 6-digit OTP, kept only as an HMAC in the key-value store (`fc:otp:<hmac(mobile)>`) for 10 minutes. Each code allows 3 wrong tries, then it is burned. Resend cooldown is 60 s, with at most 3 codes per hour per number (`OTP_LIMIT`) and 10 per hour per IP. The forgot-password response is the same whether or not the number exists. `verify-otp` returns a 5-minute single-use reset JWT, signed with its own secret. An invalid, expired or reused reset token gives `OTP_EXPIRED`, so the user starts again. Both reset and change-password are audited. Reset signs out every session; change-password signs out every session except the current one.

**Redis optional in development.** Without `REDIS_URL`: in-memory rate limiter, key-value store and Socket.IO adapter, and an in-process job runner with the same retry policy. `env.ts` refuses to start in production without Redis, or with `SMS_PROVIDER=console`.

**Passwords:** Argon2id with m = 64 MiB, t = 3, p = 4, rehashed on login when the parameters change. Unknown numbers still pay for one verification, so response timing does not reveal which numbers exist.

## Consequences

- Later modules call `api.get/post/…` with the registry path and get auth and role checks for free; scoping (404 outside scope) stays in each service.
- Without Redis, OTPs, the session blacklist and rate-limit counters are lost on restart and are not shared between processes. This is acceptable for one development server only.
- `avatarUrl` in `SessionUser` is `null` until the uploads module can sign photo URLs.
