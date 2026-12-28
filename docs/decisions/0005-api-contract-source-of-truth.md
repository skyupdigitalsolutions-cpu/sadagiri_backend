# 0005: packages/contracts is the single source of truth for the API

Date: 23 December 2026 · Status: accepted

## Context

The four frontends were built before the backend, each against its own mock. Over time they had drifted: change-password lived at two different paths, uploads used `purpose` in one app and `context` in another, device tokens went to `/notifications/devices` or `/users/me/fcm-token`, notification types and socket event names differed per app, and the specification itself lists different enum values in different sections.

## Decision

- `packages/contracts` defines every type, enum, endpoint (`src/endpoints.ts`) and socket event (`src/realtime.ts`). Where the spec text disagrees, contracts win and the difference is recorded in `docs/api/spec-deviations.md`.
- The Prisma schema mirrors contract enums (each tagged `// LIST_NAME`).
- `npm run check:contract` enforces it: every frontend call must be in the registry with the same response and body types, have a mock, and respect access and idempotency; database enums must equal their contract lists; socket event names must be in the contract; mock field errors must be translation keys.
- Socket clients are typed `Socket<ServerToClient, ClientToServer>`, so payload changes break the TypeScript build.

## Consequences

- Changing an endpoint means changing contracts first, then every caller and mock, then the backend; the checker lists what is out of step.
- The backend's route tests can import `@fc/contracts/endpoints` to assert that every registry entry is implemented and nothing else is exposed.
