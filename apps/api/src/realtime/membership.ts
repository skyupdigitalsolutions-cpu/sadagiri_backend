/**
 * Lets a module put already-connected sockets into a room (e.g. both participants of a new conversation)
 * without importing the gateway. The gateway installs the joiner; without a gateway (tests, jobs) it is a no-op.
 * With the Redis adapter `socketsJoin` reaches sockets on every API process.
 */
type Joiner = (userIds: readonly string[], room: string) => void;
let joiner: Joiner | undefined;

export function setRoomJoiner(next: Joiner | undefined): void {
  joiner = next;
}

export function joinUsersToRoom(userIds: readonly string[], room: string): void {
  joiner?.(userIds, room);
}
