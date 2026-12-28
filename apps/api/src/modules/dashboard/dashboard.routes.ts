import type { RequestHandler } from 'express';
import { authOf } from '../../common/context';
import type { ContractRouter } from '../../common/contract-router';
import { sendData } from '../../common/http';
import { parse } from '../../common/validation';
import { activityQuery, approvalChartQuery, dashboardService as svc, visitChartQuery } from './dashboard.service';

const stats: RequestHandler = async (req, res) => sendData(res, await svc.stats(authOf(req)));
const visitChart: RequestHandler = async (req, res) => sendData(res, await svc.visitChart(parse(visitChartQuery, req.query).days));
const approvalChart: RequestHandler = async (req, res) => sendData(res, await svc.approvalChart(parse(approvalChartQuery, req.query).weeks));
const taskCompletion: RequestHandler = async (_req, res) => sendData(res, await svc.taskCompletion());
const recentActivity: RequestHandler = async (req, res) => sendData(res, await svc.recentActivity(parse(activityQuery, req.query).limit));

export function registerDashboardRoutes(api: ContractRouter): void {
  api
    .get('/dashboard/stats', stats)
    .get('/dashboard/visit-chart', visitChart)
    .get('/dashboard/approval-chart', approvalChart)
    .get('/dashboard/task-completion', taskCompletion)
    .get('/dashboard/recent-activity', recentActivity);
}
