import type { RequestHandler } from 'express';
import { authOf, metaOf } from '../../common/context';
import { sendData } from '../../common/http';
import { parse } from '../../common/validation';
import { changeRequestBody, deviceBody, deviceTokenParam, updateMeBody } from './users.schemas';
import { usersService } from './users.service';

export const usersController = {
  /** Access staff + family (registry); the shape depends on who asks. */
  me: (async (req, res) => {
    const auth = authOf(req);
    sendData(res, auth.role === 'family' ? await usersService.familyProfile(auth) : await usersService.staffProfile(auth));
  }) satisfies RequestHandler,

  updateMe: (async (req, res) => {
    sendData(res, await usersService.updateMe(authOf(req), parse(updateMeBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,

  requestChange: (async (req, res) => {
    sendData(res, await usersService.requestChange(authOf(req), parse(changeRequestBody, req.body)), 201);
  }) satisfies RequestHandler,

  preferences: (async (req, res) => {
    sendData(res, await usersService.preferences(authOf(req)));
  }) satisfies RequestHandler,

  savePreferences: (async (req, res) => {
    sendData(res, await usersService.savePreferences(authOf(req), req.body));
  }) satisfies RequestHandler,

  registerDevice: (async (req, res) => {
    await usersService.registerDevice(authOf(req), parse(deviceBody, req.body));
    sendData(res, null);
  }) satisfies RequestHandler,

  unregisterDevice: (async (req, res) => {
    const { token } = parse(deviceTokenParam, req.params);
    await usersService.unregisterDevice(authOf(req), token);
    sendData(res, null);
  }) satisfies RequestHandler,
};
