import type { RequestHandler } from 'express';
import { authOf, metaOf } from '../../common/context';
import { sendData, sendPage } from '../../common/http';
import { idParam } from '../../common/schemas';
import { parse } from '../../common/validation';
import { careUpdateReview } from './care-update-review';
import { careUpdateSubmission } from './care-update-submission';
import { careUpdateTasks } from './care-update-tasks';
import { careUpdateListQuery, careUpdateResubmitBody, careUpdateSubmitBody, mineQuery, rejectBody, taskResubmitBody, taskSubmitBody } from './care-updates.schemas';
import { careUpdatesService as svc } from './care-updates.service';

export const careUpdatesController = {
  list: (async (req, res) => {
    const { items, pagination } = await svc.list(authOf(req), parse(careUpdateListQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,
  submit: (async (req, res) => {
    sendData(res, await careUpdateSubmission.submit(authOf(req), parse(careUpdateSubmitBody, req.body), metaOf(req)), 201);
  }) satisfies RequestHandler,
  submitTask: (async (req, res) => {
    sendData(res, await careUpdateTasks.submit(authOf(req), parse(taskSubmitBody, req.body), metaOf(req)), 201);
  }) satisfies RequestHandler,
  resubmitTask: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await careUpdateTasks.resubmit(authOf(req), id, parse(taskResubmitBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,
  withdraw: (async (req, res) => {
    sendData(res, await careUpdateTasks.withdraw(authOf(req), idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,
  detail: (async (req, res) => {
    sendData(res, await svc.detail(authOf(req), idParam(req.params)));
  }) satisfies RequestHandler,
  resubmit: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await careUpdateSubmission.resubmit(authOf(req), id, parse(careUpdateResubmitBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,
  approve: (async (req, res) => {
    sendData(res, await careUpdateReview.approve(authOf(req), idParam(req.params), metaOf(req)));
  }) satisfies RequestHandler,
  reject: (async (req, res) => {
    const id = idParam(req.params);
    sendData(res, await careUpdateReview.reject(authOf(req), id, parse(rejectBody, req.body), metaOf(req)));
  }) satisfies RequestHandler,
  history: (async (req, res) => {
    sendData(res, await svc.history(idParam(req.params)));
  }) satisfies RequestHandler,
  counts: (async (_req, res) => {
    sendData(res, await svc.counts());
  }) satisfies RequestHandler,
  mine: (async (req, res) => {
    const { items, pagination } = await svc.mine(authOf(req), parse(mineQuery, req.query));
    sendPage(res, items, pagination);
  }) satisfies RequestHandler,
  mineCounts: (async (req, res) => {
    sendData(res, await svc.mineCounts(authOf(req)));
  }) satisfies RequestHandler,
};
