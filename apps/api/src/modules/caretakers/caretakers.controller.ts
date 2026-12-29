import type { RequestHandler } from 'express';
import { authOf, metaOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { documentKindParam, idParam } from '../../common/schemas';
import { parse, parseBoth } from '../../common/validation';
import { accountLifecycle } from '../accounts/account-lifecycle';
import { checkMobileQuery, rejectBody, staffCreateBody, staffCreateExtras, staffListQuery, staffLookupQuery } from './caretakers.schemas';
import { caretakersService as svc } from './caretakers.service';

export const caretakersController = {
  list: (async (req, res) => {
    const { items, pagination } = await svc.list(parse(staffListQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    const [body, extras] = parseBoth(staffCreateBody, staffCreateExtras, req.body);
    sendData(res, await svc.create(authOf(req), body, extras, metaOf(req)), 201);
  }) satisfies RequestHandler,

  document: (async (req, res) => {
    sendData(res, await svc.openDocument(authOf(req), idParam(req.params), documentKindParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    sendData(res, await svc.detail(idParam(req.params)));
  }) satisfies RequestHandler,

  approve: (async (req, res) => {
    sendData(res, await accountLifecycle.approve(authOf(req), 'staff', idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  reject: (async (req, res) => {
    const id = idParam(req.params);
    const { reason } = parse(rejectBody, req.body);
    sendData(res, await accountLifecycle.reject(authOf(req), 'staff', id, reason, metaOf(req)));
  }) satisfies RequestHandler,

  deactivate: (async (req, res) => {
    sendData(res, await accountLifecycle.deactivate(authOf(req), 'staff', idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  reactivate: (async (req, res) => {
    sendData(res, await accountLifecycle.reactivate(authOf(req), 'staff', idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  checkMobile: (async (req, res) => {
    sendData(res, await svc.mobileAvailable(parse(checkMobileQuery, req.query).number));
  }) satisfies RequestHandler,

  lookup: (async (req, res) => {
    sendData(res, await svc.lookup(parse(staffLookupQuery, req.query).role));
  }) satisfies RequestHandler,
};
