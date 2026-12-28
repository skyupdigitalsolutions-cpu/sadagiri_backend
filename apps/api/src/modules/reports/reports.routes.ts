import type { RequestHandler } from 'express';
import { z } from 'zod';
import { authOf, metaOf } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { sendData } from '../../common/http';
import { parse } from '../../common/validation';
import { reportQuery, reportsService as svc, reportTypeOf } from './reports.service';

const withType = reportQuery.extend({ type: z.string().optional(), format: z.string().optional() });

const admin: RequestHandler = async (req, res) => {
  sendData(res, await svc.admin(reportTypeOf(req.params.type), parse(reportQuery, req.query)));
};
const family: RequestHandler = async (req, res) => {
  sendData(res, await svc.family(authOf(req), parse(withType, req.query)));
};
/** text/csv, not the JSON envelope (endpoints.ts: response 'file'). */
const exportCsv: RequestHandler = async (req, res) => {
  const { type, format: _format, ...q } = parse(withType, req.query);
  const file = await svc.export(authOf(req), type, q, metaOf(req));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(file.body);
};

/** /reports and /reports/export before /reports/:type, or "export" would be read as a report type. */
export function registerReportRoutes(api: ContractRouter): void {
  api.get('/reports', family).get('/reports/export', exportCsv).get('/reports/:type', admin);
}
