import { ContractRouter } from './common/contract-router';
import { registerAppConfigRoutes } from './modules/app-config/app-config.routes';
import { registerAuthRoutes } from './modules/auth/auth.routes';
import { registerAdminUserRoutes } from './modules/admin-users/admin-users';
import { registerCarePlanRoutes } from './modules/care-plans/care-plans.routes';
import { registerCareUpdateRoutes } from './modules/care-updates/care-updates.routes';
import { registerCaretakerRoutes } from './modules/caretakers/caretakers.routes';
import { registerFamilyMemberRoutes } from './modules/family-members/family-members.routes';
import { registerNotificationRoutes } from './modules/notifications/notifications.routes';
import { registerPatientRoutes } from './modules/patients/patients.routes';
import { registerVisitRoutes } from './modules/visits/visits.routes';
import { registerRegistrationRoutes } from './modules/registration/registration.routes';
import { registerStaffHomeRoutes } from './modules/staff-home/staff-home';
import { registerUploadRoutes } from './modules/uploads/uploads.routes';
import { registerUserRoutes } from './modules/users/users.routes';
import { registerAlertRoutes } from './modules/alerts/alerts.routes';
import { registerDoctorHomeRoutes } from './modules/doctor-home/doctor-home';
import { registerConversationRoutes } from './modules/conversations/conversations.routes';
import { registerFamilyDashboardRoutes } from './modules/family-dashboard/family-dashboard';
import { registerDashboardRoutes } from './modules/dashboard/dashboard.routes';
import { registerReportRoutes } from './modules/reports/reports.routes';
import { registerSettingsRoutes } from './modules/settings/settings.routes';
import { registerLoginLocationRoutes } from './modules/login-location/login-location.routes';
import { registerAuditLogRoutes } from './modules/audit-logs/audit-logs';
import { registerDoctorVisitRoutes } from './modules/doctor-visits/doctor-visits';
import { registerMedicalRecordRoutes } from './modules/medical-records/medical-records';
import { registerPrescriptionRoutes } from './modules/prescriptions/prescriptions.routes';

/**
 * Builds the /api/v1 router. Add each module here as it is implemented.
 * Order matters for overlapping paths: fixed paths (/patients/search) before parameterised ones (/patients/:id).
 */
export function buildApiRouter(): ContractRouter {
  const api = new ContractRouter();
  registerAppConfigRoutes(api);
  registerAuthRoutes(api);
  registerRegistrationRoutes(api);
  registerUploadRoutes(api);
  registerUserRoutes(api);
  registerPatientRoutes(api);
  registerCaretakerRoutes(api);
  registerLoginLocationRoutes(api);
  registerFamilyMemberRoutes(api);
  registerAdminUserRoutes(api);
  registerCarePlanRoutes(api);
  registerVisitRoutes(api);
  registerCareUpdateRoutes(api);
  registerStaffHomeRoutes(api);
  registerNotificationRoutes(api);
  registerPrescriptionRoutes(api);
  registerDoctorVisitRoutes(api);
  registerMedicalRecordRoutes(api);
  registerAlertRoutes(api);
  registerDoctorHomeRoutes(api);
  registerConversationRoutes(api);
  registerFamilyDashboardRoutes(api);
  registerDashboardRoutes(api);
  registerReportRoutes(api);
  registerSettingsRoutes(api);
  registerAuditLogRoutes(api);
  return api;
}
