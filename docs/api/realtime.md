# Real-time events (Socket.IO)

Source of truth: `packages/contracts/src/realtime.ts`. All four apps type their sockets as `Socket<ServerToClient, ClientToServer>`, so a payload change in contracts breaks the build where it matters, and `npm run check:contract` fails on any event name that is not listed there.

## Connection

- URL: the API origin (`VITE_SOCKET_URL` / `EXPO_PUBLIC_SOCKET_URL`), path `/socket.io`. Mobile apps use the `websocket` transport only.
- Auth: `auth: { token }` with the access token. The server rejects expired tokens; the client reconnects with a fresh one after refreshing.
- One socket per signed-in user. On sign-out or deactivation the server disconnects every socket of that user.

## Rooms (joined by the server, never by the client)

| Room | Members |
|---|---|
| `user:<userId>` | every user |
| `role:admin` | admin and super admin |
| `patient:<patientId>:staff` | caretaker, nurse and doctor assigned to that patient |
| `patient:<patientId>:family` | the linked family member (approved data only) |
| `conversation:<id>` | the conversation's participants (joined on connect; both sides' open sockets join at once when a conversation is created) |

Events are written to `outbox_events` in the same transaction as the change, then published; every payload has `eventId` so clients drop duplicates. Clients treat events as "something changed, refetch", so a missed event only delays a screen until the next fetch.

## Server → client

| Event | Payload (besides `eventId`, `at`) | Sent to | Listened to by |
|---|---|---|---|
| `care-update:submitted` | careUpdateId, kind (visit \| task), patientId, patientName, caretakerName | role:admin | admin-web |
| `care-update:approved` | careUpdateId, kind, patientId, patientName | role:admin, the caretaker's user room, patient family room | all four |
| `care-update:rejected` | careUpdateId, kind, patientId, patientName, reason? | role:admin, the caretaker's user room (never family) | admin-web, care-mobile |
| `visit:scheduled` | visitId, patientId | the staff member, patient family room, role:admin | all four |
| `visit:cancelled` | visitId, patientId | same | all four |
| `visit:status-changed` | visitId, patientId, status | same | all four |
| `prescription:submitted` | prescriptionId, patientId | role:admin | admin-web |
| `prescription:approved` | prescriptionId, patientId | the doctor, patient family room (only once approved, or published directly by an admin or trusted prescriber) | family apps, care-mobile |
| `prescription:rejected` | prescriptionId, patientId, reason | the doctor (never family) | care-mobile |
| `record:published` | recordId, patientId | patient family room | family apps |
| `care-team:changed` | patientId | patient family room | family apps |
| `alert:new` | alertId, patientId, patientName, source, severity, title | role:admin, patient staff room. **Never a family room** | admin-web, care-mobile |
| `alert:status-changed` | alertId, patientId, status | role:admin, patient staff room, the assignee's user room. **Never a family room** | admin-web, care-mobile |
| `message:new` | the full `Message` | conversation room + each participant's user room (one emit, so a socket gets it once) | all four |
| `message:read` | conversationId, userId | conversation room + each participant's user room | all four |
| `user:typing` | conversationId, userId, name | conversation room, except the sender | all four |
| `notification:new` | the full `Notification` | the recipient's user room | all four |
| `family:access-revoked` | patientId | the family member's user room | family apps (sign out, explain) |
| `account:deactivated` | — | the user's room, then disconnect | all four (sign out, explain) |

## Client → server

| Event | Payload | Rule |
|---|---|---|
| `user:typing` | conversationId | At most every 3 s. Server checks the sender is a participant, then relays `user:typing` with userId and name |
