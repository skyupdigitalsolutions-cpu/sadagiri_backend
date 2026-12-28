/**
 * Process lifecycle shared by the server and /health: once shutdown starts, /health answers 503 so the load
 * balancer stops routing new requests here while in-flight ones finish.
 */
let shuttingDown = false;

export const isShuttingDown = (): boolean => shuttingDown;

export function markShuttingDown(): void {
  shuttingDown = true;
}
