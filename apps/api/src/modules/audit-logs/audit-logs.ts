import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { AuditLog, Pagination } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { Prisma } from '../../generated/prisma/client';
import type { ContractRouter } from '../../common/contract-router';
import { pagination, sendPage } from '../../common/http';
import { pageQueryShape } from '../../common/schemas';
import { parse } from '../../common/validation';

export const auditLogQuery = z.object(pageQueryShape);

const ACTIONS = ['create', 'update', 'delete', 'approve', 'reject', 'login', 'logout', 'password_change', 'status_change', 'download', 'export'] as const;
const RESOURCES = ['user', 'patient', 'care_update', 'visit', 'prescription', 'medical_record', 'care_plan', 'alert', 'conversation', 'settings', 'doctor_visit', 'report'] as const;

/**
 * GET /audit-logs (super_admin): newest first, paged, read-only. Search matches the actor's name, the record
 * label, or an action / resource name (e.g. "export", "prescription"). `changes` is not part of AuditLog, and
 * writeAudit redacts secret-looking keys before anything is stored.
 */
export const auditLogsService = {
  async list(q: z.output<typeof auditLogQuery>): Promise<{ items: AuditLog[]; pagination: Pagination }> {
    const db = getDb();
    const s = q.search.toLowerCase();
    const or: Prisma.AuditLogWhereInput[] = s
      ? [
          { performedBy: { name: { contains: q.search, mode: 'insensitive' } } },
          { resourceLabel: { contains: q.search, mode: 'insensitive' } },
          ...ACTIONS.filter((a) => a.includes(s.replace(/\s+/g, '_'))).map((a) => ({ action: a })),
          ...RESOURCES.filter((r) => r.includes(s.replace(/\s+/g, '_'))).map((r) => ({ resource: r })),
        ]
      : [];
    const where: Prisma.AuditLogWhereInput = or.length ? { OR: or } : {};
    const [rows, total] = await Promise.all([
      db.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: { id: true, action: true, resource: true, resourceLabel: true, resourceId: true, ipAddress: true, createdAt: true, performedBy: { select: { name: true, role: true } } },
      }),
      db.auditLog.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({
        _id: r.id,
        actor: { name: r.performedBy.name, role: r.performedBy.role },
        action: r.action,
        entity: r.resource,
        entityLabel: r.resourceLabel ?? r.resourceId,
        ip: r.ipAddress ?? '',
        createdAt: r.createdAt.toISOString(),
      })),
      pagination: pagination(q.page, q.limit, total),
    };
  },
};

const list: RequestHandler = async (req, res) => {
  const { items, pagination: p } = await auditLogsService.list(parse(auditLogQuery, req.query));
  sendPage(res, items, p);
};

export function registerAuditLogRoutes(api: ContractRouter): void {
  api.get('/audit-logs', list);
}
