# ADR 0016: Caretaker sign-in location

Status: accepted · 2027-01-02

A caretaker works in one house. They should be able to sign in to the Care Team app, and start each day, only
from that house. The first time, they lock the house's location in the app; after that they can sign in only
within `loginRadiusMeters` (default 100 m) of it. Admins see the locked place and every check. Nurses, doctors,
family members and admins are not affected. This is separate from the visit check-in radius (150 m, recorded
only, unchanged).

## Rules (the server decides, never the app)

- Role `caretaker` only. One locked place per caretaker. The caretaker can never change it; only an admin can
  reset it (the caretaker then locks a new place at the next sign-in).
- `POST /auth/login` takes optional `location: { lat, lng, accuracy, mocked }` and `lockLocation`. The password
  and the account status are checked first: a wrong password says nothing about location. Then, in this order:
  1. no location → `403 LOCATION_REQUIRED`
  2. `mocked: true` → `403 LOCATION_MOCKED`
  3. accuracy missing or over 100 m → `403 LOCATION_INACCURATE` (`details.accuracyMeters`, `requiredMeters`)
  4. nothing locked and `lockLocation` not true → `403 LOCATION_NOT_LOCKED`, no token
  5. locking needs accuracy ≤ 50 m; the place is saved and the caretaker is signed in. The insert is one
     statement (`INSERT … ON CONFLICT DO NOTHING`, or `UPDATE … WHERE locked_at IS NULL` after a reset), so two
     requests at the same moment cannot create two places: the loser re-reads the place and is checked against it.
  6. distance ≤ `loginRadiusMeters` signs in; further → `403 LOCATION_OUTSIDE` (`details.distanceMeters`,
     `radiusMeters`). The reading's accuracy is **not** added to the radius.
  `lockLocation` is ignored once a place is locked. The rule applies on every platform, with or without the
  `X-Platform` header (web included).
- **Daily check.** A caretaker session needs a passed check on each calendar day in India (Asia/Kolkata).
  `sessions.location_checked_on` holds the India date of the session's last passed check (NULL for sessions
  from before this change, so they are checked too). `POST /auth/refresh-token` takes the same fields; when
  today's check is missing it applies the same rules **before** rotating the token. A refused check does not
  rotate, revoke or count as token reuse, and the web refresh cookie is kept: the same refresh token works once
  the caretaker is at the house. Access tokens last 15 minutes, so a caretaker's API access ends within 15
  minutes of midnight until the check passes.
- **Live updates.** The Socket.IO handshake computes a deadline for caretaker sockets: without today's check,
  the access token's expiry (≤ 15 min); with it, the next India midnight (plus up to a minute of jitter). The
  socket is disconnected then; the app reconnects with the new token after the check.
- **Switch.** `SystemSettings.loginLocationEnabled` (default true) and `loginRadiusMeters` (default 100,
  50–500). Off: caretakers sign in and refresh as before; locked places are kept.
- **Admin exception.** "Allow from anywhere today" sets `allowed_until` to the next India midnight. While it is
  active steps 1–6 are skipped; a location sent anyway is still recorded (`allowed_by_admin`).
- All location errors are 403 with `ERROR_CODES` values and translations. The apps treat them as "do the
  location step", never as "session expired".

## Data

One additive migration (`20270102090000_caretaker_login_location`):

- `caretaker_login_locations` (one row per caretaker): latitude, longitude, accuracy, `locked_at`,
  `allowed_until`. The place columns are all NULL (not locked / reset) or all set (CHECK constraint).
- `login_location_checks`: caretaker, time, kind (`sign_in` | `daily`), result (`passed`, `locked`, `outside`,
  `inaccurate`, `mocked`, `allowed_by_admin`), lat, lng, accuracy, distance. Every result is recorded except
  `LOCATION_REQUIRED` and `LOCATION_NOT_LOCKED` (those are steps of the sign-in, not attempts). Rows are written
  outside the sign-in transaction, so refusals are kept. A daily job (`loginLocation.cleanup`) deletes rows
  older than 90 days.
- `sessions.location_checked_on DATE`.
- `fc_app` may not delete or truncate `caretaker_login_locations` (reset clears the columns) and may not update
  or truncate `login_location_checks` (append-only, deleted only by age). `fc_readonly` cannot read either
  table.

## Privacy and limits

- Coordinates are never written to logs (pino redacts `location`, `latitude`, `longitude`; request bodies are
  never logged) or to audit text. Reset and exception are audited (`update` · `user`) with the reason and
  `loginLocation: { from, to }` / `{ allowedUntil }`, without coordinates.
- Only admins read them: `GET /caretakers/:id/login-location`, `POST …/reset`, `POST …/allow-today` (reason
  10–500 characters). A wrong id or a non-caretaker is 404. Families never see them; the caretaker's own
  session only carries `{ required, lockedAt, checkedOn }`.
- `LOCATION_REQUIRED` and `LOCATION_NOT_LOCKED` give back the sign-in rate-limit point (5 per minute per IP), so
  the location steps don't use it up; wrong passwords still count.

## Care Team app

- Sign-in: the first request has no location; on `LOCATION_REQUIRED` the app asks for location permission
  (so nurses and doctors are never asked), needs precise location, reads with the highest accuracy for up to
  20 s keeping the best reading, sends expo-location's `mocked`, and retries. The password stays in the form's
  memory only. First time: the "Lock this location" screen with the GPS accuracy and the warning.
- Each new India day, when the app opens or comes to the front, it runs the check and shows only "Checking your
  location". On failure: a full screen with the reason (too far with the distance, weak GPS, GPS off,
  permission refused with a button to phone Settings, approximate only, fake location app) and "Check again".
  It never signs out or touches drafts and the offline queue; queued items are sent after the check passes.
  Offline, drafts work as before and the check runs when the internet is back, before anything is sent.
- The sign-in and location screens always show buttons to call 108, the helpline and the admin desk.
- Location is read only while the app is open. `ACCESS_BACKGROUND_LOCATION` stays blocked. The permission text
  now names the sign-in check. App version 1.1.0 (iOS build 2, Android versionCode 2).
- Demo mode applies the same rules against a pretend location (at the house, 500 m away, weak GPS, next day),
  with the locked place saved on the phone. The control lives in `src/mocks/` and is not in production builds.

## Limits of what the server can know

The phone reports the location. `mocked` catches common fake-location apps on Android and simulated locations
on iOS, but a rooted phone can lie. The check raises the bar and leaves an audit trail for admins; it is not
proof of presence.

## Alternatives considered

- Adding the reading's accuracy to the radius: rejected (requested), it would let a 100 m reading pass from
  200 m away.
- Checking on every refresh: rejected, it would read the location every 15 minutes. Once per India day is
  enough.
- Background location: rejected, no tracking outside the open app.
