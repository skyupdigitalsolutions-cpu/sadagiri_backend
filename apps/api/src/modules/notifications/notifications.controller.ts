import type { RequestHandler } from 'express';
import { authOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse } from '../../common/validation';
import { notificationListQuery } from './notifications.schemas';
import { notificationsService as svc } from './notifications.service';

export const notificationsController = {
  list: (async (req, res) => {
    const { items, pagination } = await svc.list(authOf(req), parse(notificationListQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,
  unreadCount: (async (req, res) => {
    sendData(res, await svc.unreadCount(authOf(req)));
  }) satisfies RequestHandler,
  markRead: (async (req, res) => {
    sendData(res, await svc.markRead(authOf(req), idParam(req.params)));
  }) satisfies RequestHandler,
  markAllRead: (async (req, res) => {
    sendData(res, await svc.markAllRead(authOf(req)));
  }) satisfies RequestHandler,
};
