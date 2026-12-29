import type { RequestHandler } from 'express';
import { rejectReasonSchema } from '@fc/validation';
import { authOf, metaOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { documentKindParam, idParam } from '../../common/schemas';
import { parse, parseBoth } from '../../common/validation';
import { accountLifecycle } from '../accounts/account-lifecycle';
import { caretakersService } from '../caretakers/caretakers.service';
import { checkMobileQuery, familyCreateBody, familyCreateExtras, familyListQuery } from './family-members.schemas';
import { familyMembersService as svc } from './family-members.service';

export const familyMembersController = {
  list: (async (req, res) => {
    const { items, pagination } = await svc.list(parse(familyListQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    sendData(res, await svc.detail(idParam(req.params)));
  }) satisfies RequestHandler,

  document: (async (req, res) => {
    sendData(res, await svc.openDocument(authOf(req), idParam(req.params), documentKindParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    const [body, extras] = parseBoth(familyCreateBody, familyCreateExtras, req.body);
    sendData(res, await svc.create(authOf(req), body, extras, metaOf(req)), 201);
  }) satisfies RequestHandler,

  approve: (async (req, res) => {
    sendData(res, await accountLifecycle.approve(authOf(req), 'family', idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  reject: (async (req, res) => {
    const id = idParam(req.params);
    const { reason } = parse(rejectReasonSchema, req.body);
    sendData(res, await accountLifecycle.reject(authOf(req), 'family', id, reason, metaOf(req)));
  }) satisfies RequestHandler,

  deactivate: (async (req, res) => {
    sendData(res, await accountLifecycle.deactivate(authOf(req), 'family', idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  reactivate: (async (req, res) => {
    sendData(res, await accountLifecycle.reactivate(authOf(req), 'family', idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,

  unlink: (async (req, res) => {
    await accountLifecycle.unlink(authOf(req), idParam(req.params), metaOf(req));
    sendData(res, null);
  }) satisfies RequestHandler,

  /** Mobiles are unique across all accounts, so this is the same check as for the care team. */
  checkMobile: (async (req, res) => {
    sendData(res, await caretakersService.mobileAvailable(parse(checkMobileQuery, req.query).number));
  }) satisfies RequestHandler,
};
