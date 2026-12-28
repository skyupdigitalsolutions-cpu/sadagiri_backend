import type { RequestHandler } from 'express';
import { authOf, metaOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse, parseBoth } from '../../common/validation';
import {
  assignedQuery,
  checkDuplicateQuery,
  checkMobileQuery,
  lookupQuery,
  patientBody,
  patientExtras,
  patientListQuery,
  patientVisitsQuery,
  vitalsQuery,
} from './patients.schemas';
import { patientsService as svc } from './patients.service';

export const patientsController = {
  list: (async (req, res) => {
    const { items, pagination } = await svc.list(parse(patientListQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    sendData(res, await svc.get(authOf(req), idParam(req.params)));
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    const [body] = parseBoth(patientBody, patientExtras, req.body);
    sendData(res, await svc.create(authOf(req), body, metaOf(req)), 201);
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    const id = idParam(req.params);
    const [body, extras] = parseBoth(patientBody, patientExtras, req.body);
    sendData(res, await svc.update(authOf(req), id, body, extras.version, metaOf(req)));
  }) satisfies RequestHandler,

  vitals: (async (req, res) => {
    sendData(res, await svc.vitals(idParam(req.params), parse(vitalsQuery, req.query).days));
  }) satisfies RequestHandler,

  visits: (async (req, res) => {
    const { scope, limit } = parse(patientVisitsQuery, req.query);
    sendData(res, await svc.visits(idParam(req.params), scope, limit));
  }) satisfies RequestHandler,

  careTeam: (async (req, res) => {
    sendData(res, await svc.careTeam(authOf(req), idParam(req.params)));
  }) satisfies RequestHandler,

  checkMobile: (async (req, res) => {
    const { number, excludeId } = parse(checkMobileQuery, req.query);
    sendData(res, await svc.checkMobile(number, excludeId));
  }) satisfies RequestHandler,

  checkDuplicate: (async (req, res) => {
    const { name, dob, excludeId } = parse(checkDuplicateQuery, req.query);
    sendData(res, await svc.checkDuplicate(name, dob, excludeId));
  }) satisfies RequestHandler,

  lookup: (async (req, res) => {
    sendData(res, await svc.lookup(parse(lookupQuery, req.query).search));
  }) satisfies RequestHandler,

  assigned: (async (req, res) => {
    sendData(res, await svc.assigned(authOf(req), parse(assignedQuery, req.query).q));
  }) satisfies RequestHandler,
};
