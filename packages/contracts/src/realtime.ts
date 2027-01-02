/**
 * Socket.IO contract (spec 6.8). One connection per signed-in user, authenticated with the access token
 * (`auth: { token }`). The server joins each socket to rooms and emits only what that user may see:
 *   user:<userId>            every user
 *   role:admin               super_admin and admin
 *   patient:<patientId>:staff  assigned caretaker / nurse / doctor
 *   patient:<patientId>:family the linked family member (approved data only)
 *   conversation:<id>        conversation participants
 * Every server event carries `eventId` (UUID from the outbox) so clients can drop duplicates.
 */
import type { AlertStatus, CareUpdateKind, Id, IsoDate, Message, Notification, Severity, VisitStatus } from './index';

export interface EventMeta {
  eventId: Id;
  at: IsoDate;
}

/** Server → client events and their payloads. */
export interface ServerEvents {
  'care-update:submitted': EventMeta & { careUpdateId: Id; kind: CareUpdateKind; patientId: Id; patientName: string; caretakerName: string };
  'care-update:approved': EventMeta & { careUpdateId: Id; kind: CareUpdateKind; patientId: Id; patientName: string };
  'care-update:rejected': EventMeta & { careUpdateId: Id; kind: CareUpdateKind; patientId: Id; patientName: string; reason?: string };
  'visit:scheduled': EventMeta & { visitId: Id; patientId: Id };
  'visit:cancelled': EventMeta & { visitId: Id; patientId: Id };
  'visit:status-changed': EventMeta & { visitId: Id; patientId: Id; status: VisitStatus };
  'prescription:submitted': EventMeta & { prescriptionId: Id; patientId: Id };
  'prescription:approved': EventMeta & { prescriptionId: Id; patientId: Id };
  'prescription:rejected': EventMeta & { prescriptionId: Id; patientId: Id; reason: string };
  'record:published': EventMeta & { recordId: Id; patientId: Id };
  'care-team:changed': EventMeta & { patientId: Id };
  'alert:new': EventMeta & { alertId: Id; patientId: Id; patientName: string; source: 'concern' | 'emergency'; severity: Severity; title: string };
  'alert:status-changed': EventMeta & { alertId: Id; patientId: Id; status: AlertStatus };
  'message:new': Message & { eventId: Id };
  'message:read': EventMeta & { conversationId: Id; userId: Id };
  'user:typing': { conversationId: Id; userId: Id; name: string };
  'notification:new': Notification & { eventId: Id };
  'family:access-revoked': EventMeta & { patientId: Id };
  'account:deactivated': EventMeta;
}

/** For socket.io-client: `Socket<ServerToClient, ClientToServer>` makes payloads type-checked. */
export type ServerToClient = { [K in keyof ServerEvents]: (payload: ServerEvents[K]) => void };
export type ClientToServer = { [K in keyof ClientEvents]: (payload: ClientEvents[K]) => void };

/** Client → server events. */
export interface ClientEvents {
  /** Sent at most every 3 s while typing; the server relays `user:typing` to the other participants. */
  'user:typing': { conversationId: Id };
}

export const SERVER_EVENTS = [
  'care-update:submitted',
  'care-update:approved',
  'care-update:rejected',
  'visit:scheduled',
  'visit:cancelled',
  'visit:status-changed',
  'prescription:submitted',
  'prescription:approved',
  'prescription:rejected',
  'record:published',
  'care-team:changed',
  'alert:new',
  'alert:status-changed',
  'message:new',
  'message:read',
  'user:typing',
  'notification:new',
  'family:access-revoked',
  'account:deactivated',
] as const satisfies ReadonlyArray<keyof ServerEvents>;
