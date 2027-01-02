import type { RequestHandler } from 'express';
import { loginLocationActionSchema } from '@fc/validation';
import { authOf, metaOf } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { sendData } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse } from '../../common/validation';
import { loginLocationService as svc } from './login-location.service';

/** Admin only (registry access): a caretaker's sign-in location. A wrong id or a non-caretaker → 404. */
const get: RequestHandler = async (req, res) => sendData(res, await svc.detail(idParam(req.params)));
const reset: RequestHandler = async (req, res) => {
  const id = idParam(req.params);
  const { reason } = parse(loginLocationActionSchema, req.body);
  sendData(res, await svc.reset(authOf(req), id, reason, metaOf(req)));
};
const allowToday: RequestHandler = async (req, res) => {
  const id = idParam(req.params);
  const { reason } = parse(loginLocationActionSchema, req.body);
  sendData(res, await svc.allowToday(authOf(req), id, reason, metaOf(req)));
};

export function registerLoginLocationRoutes(api: ContractRouter): void {
  api
    .get('/caretakers/:id/login-location', get)
    .post('/caretakers/:id/login-location/reset', reset)
    .post('/caretakers/:id/login-location/allow-today', allowToday);
}
