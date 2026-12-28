import type { RequestHandler } from 'express';
import { authOf } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse } from '../../common/validation';
import { conversationListQuery, conversationsService as svc, messageListQuery, sendBody, startBody } from './conversations.service';

const list: RequestHandler = async (req, res) => {
  const { items, pagination } = await svc.list(authOf(req), parse(conversationListQuery, req.query));
  sendPage(res, items, pagination);
};
/** 201 when created, 200 when the existing conversation is returned (family-web's mock). */
const start: RequestHandler = async (req, res) => {
  const { conversation, created } = await svc.start(authOf(req), parse(startBody, req.body).participantId);
  sendData(res, conversation, created ? 201 : 200);
};
const messages: RequestHandler = async (req, res) => {
  const { items, pagination } = await svc.messages(authOf(req), idParam(req.params), parse(messageListQuery, req.query));
  sendPage(res, items, pagination);
};
const send: RequestHandler = async (req, res) => {
  const id = idParam(req.params);
  sendData(res, await svc.send(authOf(req), id, parse(sendBody, req.body)), 201);
};
const read: RequestHandler = async (req, res) => {
  await svc.markRead(authOf(req), idParam(req.params));
  sendData(res, null);
};

export function registerConversationRoutes(api: ContractRouter): void {
  api
    .get('/conversations', list)
    .post('/conversations', start)
    .get('/conversations/:id/messages', messages)
    .post('/conversations/:id/messages', send)
    .put('/conversations/:id/read', read);
}
