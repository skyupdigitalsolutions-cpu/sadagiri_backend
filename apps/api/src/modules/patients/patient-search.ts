import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { PatientSearchResult } from '@fc/contracts';
import { getDb } from '../../config/database';
import type { ContractRouter } from '../../common/contract-router';
import { sendData } from '../../common/http';
import { createLimiter } from '../../common/middleware/rate-limit';
import { parse } from '../../common/validation';
import { ageOn } from '../../common/utils/ist';

/**
 * GET /patients/search: public, used while requesting family access (before the person has an account).
 * Minimal fields only (no code, address or contact), active patients only, at most 5 results, rate-limited.
 * The rest of the patients module comes later; this endpoint ships with registration because the
 * family request-access form cannot work without it.
 */
const searchLimiter = createLimiter({ name: 'patient-search', points: 20, durationSeconds: 60 });

const query = z.object({
  q: z.string().trim().max(100, 'maxLength').default(''),
  limit: z.coerce.number().int().min(1).max(5).default(5),
});

/** `%` and `_` in the search text are literal, not wildcards. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const search: RequestHandler = async (req, res) => {
  await searchLimiter.consume(req.ip ?? 'unknown');
  const { q, limit } = parse(query, req.query);
  res.setHeader('Cache-Control', 'no-store');
  if (q.length < 2) return sendData(res, [] satisfies PatientSearchResult[]);

  const rows = await getDb().patient.findMany({
    where: { status: 'active', name: { contains: escapeLike(q), mode: 'insensitive' } },
    orderBy: { name: 'asc' },
    take: limit,
    select: { id: true, name: true, dateOfBirth: true, _count: { select: { familyLinks: { where: { status: { in: ['pending', 'active'] } } } } } },
  });
  sendData(
    res,
    rows.map((p): PatientSearchResult => ({ _id: p.id, name: p.name, age: ageOn(p.dateOfBirth), hasLinkedFamily: p._count.familyLinks > 0 })),
  );
};

export function registerPatientSearchRoute(api: ContractRouter): void {
  api.get('/patients/search', search);
}
