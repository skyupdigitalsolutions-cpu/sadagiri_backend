import type { RequestHandler } from 'express';
import { authOf, metaOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse, parseBoth } from '../../common/validation';
import { carePlanBody, carePlanExtras, carePlanListQuery, cloneBody } from './care-plans.schemas';
import { carePlansService as svc } from './care-plans.service';

export const carePlansController = {
  list: (async (req, res) => {
    const { items, pagination } = await svc.list(parse(carePlanListQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    const [body, extras] = parseBoth(carePlanBody, carePlanExtras, req.body);
    sendData(res, await svc.create(authOf(req), body, extras, metaOf(req)), 201);
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    sendData(res, await svc.get(idParam(req.params)));
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    const id = idParam(req.params);
    const [body, extras] = parseBoth(carePlanBody, carePlanExtras, req.body);
    sendData(res, await svc.update(authOf(req), id, body, extras, metaOf(req)));
  }) satisfies RequestHandler,

  clone: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await svc.clone(authOf(req), id, parse(cloneBody, req.body), metaOf(req)), 201);
  }) satisfies RequestHandler,
};
