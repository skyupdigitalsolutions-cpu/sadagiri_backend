import type { RequestHandler } from 'express';
import type { ContractRouter } from '../../common/contract-router';
import { metaOf } from '../../common/context';
import { sendData } from '../../common/http';
import { parse } from '../../common/validation';
import { checkEmailQuery, checkMobileQuery, checkRegistrationQuery, familyRegisterBody, registrationStatusQuery, staffRegisterBody } from './registration.schemas';
import { registrationService as s } from './registration.service';

const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};

export const registrationController = {
  checkMobile: (async (req, res) => {
    sendData(res, await s.checkMobile(parse(checkMobileQuery, req.query).number, metaOf(req)));
  }) satisfies RequestHandler,
  checkEmail: (async (req, res) => {
    sendData(res, await s.checkEmail(parse(checkEmailQuery, req.query).email, metaOf(req)));
  }) satisfies RequestHandler,
  checkRegistration: (async (req, res) => {
    sendData(res, await s.checkRegistrationNumber(parse(checkRegistrationQuery, req.query).number, metaOf(req)));
  }) satisfies RequestHandler,
  status: (async (req, res) => {
    sendData(res, await s.status(parse(registrationStatusQuery, req.query).mobile, metaOf(req)));
  }) satisfies RequestHandler,
  registerFamily: (async (req, res) => {
    sendData(res, await s.registerFamily(parse(familyRegisterBody, req.body), metaOf(req)), 201);
  }) satisfies RequestHandler,
  registerStaff: (async (req, res) => {
    sendData(res, await s.registerStaff(parse(staffRegisterBody, req.body), metaOf(req)), 201);
  }) satisfies RequestHandler,
};

/** Self-registration (public; register endpoints are idempotent via ContractRouter). */
export function registerRegistrationRoutes(api: ContractRouter): void {
  const c = registrationController;
  api
    .get('/auth/check-mobile', noStore, c.checkMobile)
    .get('/auth/check-email', noStore, c.checkEmail)
    .get('/auth/check-registration', noStore, c.checkRegistration)
    .get('/auth/registration-status', noStore, c.status)
    .post('/auth/register', c.registerFamily)
    .post('/auth/register/staff', c.registerStaff);
}
