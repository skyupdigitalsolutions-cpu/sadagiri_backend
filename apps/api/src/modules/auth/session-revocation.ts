import { kv } from '../../infra/kv';
import { logger } from '../../common/logger';
import { ACCESS_TTL_SECONDS } from './tokens';

/**
 * Access tokens are stateless for 15 minutes. When a session ends early (logout, password change,
 * deactivation) its id goes on this list until every access token issued for it has expired
 * (spec: fc:session-blacklist). The value says which error the next request gets.
 */
export type RevocationReason = 'revoked' | 'deactivated' | 'access_revoked';
type Listener = (sessionIds: readonly string[], reason: RevocationReason) => void;

const key = (sessionId: string) => `fc:session-blacklist:${sessionId}`;
const listeners: Listener[] = [];

/** The realtime gateway subscribes here to drop the sockets of ended sessions. */
export function onSessionsRevoked(listener: Listener): void {
  listeners.push(listener);
}

export async function markSessionsRevoked(sessionIds: readonly string[], reason: RevocationReason = 'revoked'): Promise<void> {
  if (sessionIds.length === 0) return;
  // A little longer than the token lifetime, to cover clock skew.
  await Promise.all(sessionIds.map((id) => kv().set(key(id), reason, ACCESS_TTL_SECONDS + 60)));
  for (const l of listeners) {
    try {
      l(sessionIds, reason);
    } catch (err) {
      logger.error({ err }, 'session revocation listener failed');
    }
  }
}

export async function revocationOf(sessionId: string): Promise<RevocationReason | null> {
  return (await kv().get(key(sessionId))) as RevocationReason | null;
}
