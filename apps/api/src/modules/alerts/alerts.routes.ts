import type { RequestHandler } from 'express';
import { authOf, metaOf } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse } from '../../common/validation';
import { alertListQuery, alertsService as svc, assignBody, emergencyBody, statusBody } from './alerts.service';

const list: RequestHandler = async (req, res) => {
  const { items, pagination } = await svc.list(parse(alertListQuery, req.query));
  sendPage(res, items, pagination);
};
const detail: RequestHandler = async (req, res) => {
  sendData(res, await svc.staffDetail(authOf(req), idParam(req.params)));
};
const assignees: RequestHandler = async (req, res) => {
  sendData(res, await svc.assignees(idParam(req.params)));
};
const assign: RequestHandler = async (req, res) => {
  const id = idParam(req.params);
  sendData(res, await svc.assign(authOf(req), id, parse(assignBody, req.body), metaOf(req)));
};
const status: RequestHandler = async (req, res) => {
  const id = idParam(req.params);
  sendData(res, await svc.setStatus(authOf(req), id, parse(statusBody, req.body), metaOf(req)));
};
const emergency: RequestHandler = async (req, res) => {
  sendData(res, await svc.emergency(authOf(req), parse(emergencyBody, req.body), metaOf(req)), 201);
};

/** /alerts. /emergency before /:id. */
export function registerAlertRoutes(api: ContractRouter): void {
  api.get('/alerts', list).post('/alerts/emergency', emergency).get('/alerts/:id', detail).get('/alerts/:id/assignees', assignees).put('/alerts/:id/assign', assign).put('/alerts/:id/status', status);
}
