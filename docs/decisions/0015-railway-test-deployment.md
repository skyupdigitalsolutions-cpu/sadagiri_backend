# ADR 0015: Railway test deployment, staging mode and client IP header

Status: accepted · 2026-12-30

We need a public **test** deployment of the API before production hosting is chosen. It runs on Railway: one
project in Singapore with the API (Dockerfile from the `sadagiri_backend` repository), Railway Postgres, Railway
Redis and a Railway storage bucket. It holds sample data only, never real patient details. DigitalOcean is not
chosen for now. Steps and variables: `docs/deploy.md` §8.

## Staging mode: `APP_ENV=staging`

- Only valid with `NODE_ENV=production`; empty means real production. It is never a default: the image sets only
  `NODE_ENV=production`, and setting `APP_ENV` in development is refused.
- It relaxes exactly one rule: `SMS_PROVIDER=console` and `PUSH_PROVIDER=console` are allowed, so a test
  deployment needs no MSG91 or Firebase account. OTPs and temporary passwords then go to the server log only.
  They never appear in an API response, and there is no fixed OTP.
- Everything else stays as in production: `isProd` is true, so secure cookies, JSON logs and the production checks
  all apply. That covers secrets of at least 32 characters, https-only `CORS_ORIGINS` and `PUBLIC_BASE_URL`,
  Redis required, S3 storage required, and the same rate limits.

## Client IP: `CLIENT_IP_HEADER`

Railway's edge overwrites `X-Real-IP` and `X-Forwarded-For` on every request. Its hop count is not fixed and its
proxy addresses are not published, so no `TRUST_PROXY` number is both correct and impossible to fake. A new
optional `CLIENT_IP_HEADER` names one header that the edge sets: `x-real-ip` on Railway.

- With it set, `req.ip` comes from that header when it holds a single valid IP address. Otherwise the API uses
  the connection address.
- `TRUST_PROXY` must be `0`, so `X-Forwarded-For` is ignored. Setting both is refused at start-up.
- Every user of `req.ip` gets the header value automatically: rate limits, the audit log, sessions and upload
  records.
- The header is only trustworthy behind an edge that replaces it. Railway's private network skips the edge, so the
  API must not be exposed to other services there that could send the header themselves. Section 8.7 of the deploy
  guide checks this after the first deploy.

## Database role password: `FC_APP_PASSWORD`

`roles.sql` creates `fc_app` without a password. The container now sets the password on every start, after
`migrate deploy` and `roles.sql`, by running `node dist/set-app-role-password.js` over `DIRECT_DATABASE_URL`.

- The tool sends a SCRAM-SHA-256 verifier computed locally. The password never reaches Postgres or its logs, and
  the tool never prints it.
- The password is limited to URL-safe characters so it can go into `DATABASE_URL` unencoded.
- A failure stops the start (`set -e`). Without the variable, the step is skipped with a log line, and the
  manual `ALTER ROLE` route in deploy guide §2 still works.

## Sample data: `seed-staging`

`prisma/seed/seed-staging.ts`, bundled as `dist/seed-staging.js`, loads sample accounts for every role, three
sample patients, care teams, family links, care plans and a week of visits. Every row is `is_demo`.

- It refuses real production (`NODE_ENV=production` without `APP_ENV=staging`), a database that already has
  patients, and a sample mobile number that is already taken.
- It refuses a weak `SAMPLE_PASSWORD` or a published one: `Admin@123`, `Family@123` and `Care@123` appear on the
  public demo site.
- It writes everything in one transaction and never prints the password.
- It runs once inside the API container with `railway ssh`, so the database never gets a public endpoint.

## Railway specifics

- No `railway.json` or `railway.toml`. Config-as-code is deprecated (supported for existing services until
  1 January 2027). Settings live in the dashboard, and the Dockerfile is chosen with `RAILWAY_DOCKERFILE_PATH`.
- No BuildKit cache mounts in the Dockerfile. Railway only accepts them with the service ID hard-coded in the
  mount id.
- ioredis and BullMQ connections use `family: 0`, so `*.railway.internal` names resolve over IPv4 or IPv6.
- S3: the bucket uses virtual-hosted URLs with region `auto` (`S3_FORCE_PATH_STYLE=false`). The S3 client now
  computes and validates checksums only when S3 requires them. Before this, the SDK added CRC headers to uploads
  and `x-amz-checksum-mode` to presigned downloads, which S3-compatible stores may reject.
- `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=30`. Railway's default gap between SIGTERM and SIGKILL is 0 s, which would cut
  the graceful shutdown short.

## Not solved here: the web refresh cookie

With the web apps on `*.pages.dev` and the API on `*.up.railway.app`, the `SameSite=Strict` refresh cookie is a
cross-site cookie. Browsers don't send it, so a reload signs the user out. Deploy guide §8.8 compares the options;
the recommendation is a custom domain for the sites and the API. The cookie settings are unchanged.
