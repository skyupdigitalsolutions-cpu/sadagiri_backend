import type { RequestHandler } from 'express';
import { authOf, metaOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse } from '../../common/validation';
import { mineQuery, prescriptionBody, prescriptionListQuery, rejectBody } from './prescriptions.schemas';
import { prescriptionsService as svc } from './prescriptions.service';

export const prescriptionsController = {
  list: (async (req, res) => {
    const { items, pagination } = await svc.list(authOf(req), parse(prescriptionListQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,
  create: (async (req, res) => {
    sendData(res, await svc.create(authOf(req), parse(prescriptionBody, req.body), metaOf(req)), 201);
  }) satisfies RequestHandler,
  resubmit: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await svc.resubmit(authOf(req), id, parse(prescriptionBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,
  approve: (async (req, res) => {
    sendData(res, await svc.approve(authOf(req), idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,
  reject: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await svc.reject(authOf(req), id, parse(rejectBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,
  download: (async (req, res) => {
    sendData(res, await svc.download(authOf(req), idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,
  mine: (async (req, res) => {
    const { items, pagination } = await svc.mine(authOf(req), parse(mineQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,
};
