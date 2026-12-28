import type { Tx } from '../config/database';
import type { Prisma } from '../generated/prisma/client';
import type { AuditAction, AuditResource } from '../generated/prisma/enums';
import type { RequestMeta } from './context';

export interface AuditEntry {
  action: AuditAction;
  resource: AuditResource;
  resourceId: string;
  resourceLabel?: string | null;
  performedById: string;
  changes?: Prisma.InputJsonValue;
}

/** Keys whose values never belong in an audit trail (passwords, tokens, OTPs, hashes, full ID numbers). */
const SECRET_KEY = /pass(word|code)?|secret|token|otp|hash|api_?key|authori[sz]ation|cookie|govIdNumber|idNumber|pin$/i;
export const REDACTED = '[redacted]';

/** Deep copy of `changes` with every secret-looking key's value replaced; applied to every audit row. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEY.test(k) ? REDACTED : redactSecrets(v, depth + 1)]));
}

/**
 * Appends to audit_logs (append-only: a trigger rejects UPDATE/DELETE). Call inside the transaction
 * that makes the change, so the record exists exactly when the change does.
 */
export async function writeAudit(tx: Tx, entry: AuditEntry, meta: RequestMeta): Promise<void> {
  await tx.auditLog.create({
    data: {
      action: entry.action,
      resource: entry.resource,
      resourceId: entry.resourceId,
      resourceLabel: entry.resourceLabel ?? null,
      performedById: entry.performedById,
      ...(entry.changes === undefined ? {} : { changes: redactSecrets(entry.changes) as Prisma.InputJsonValue }),
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      correlationId: meta.requestId,
    },
  });
}
