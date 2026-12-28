import type { SignedUrl } from '@fc/contracts';
import { getDb } from '../../config/database';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import type { AuditResource } from '../../generated/prisma/enums';
import { defaultDisposition, getStorage, type StoredFileRef } from '../../infra/storage/storage';

/**
 * GET …/:id/download for prescriptions and medical records. The caller has already passed the scope check.
 * The audit row (action `download`) is written first: no signed URL is handed out without one.
 */
export async function auditedDownload(
  auth: AuthContext,
  file: StoredFileRef,
  subject: { resource: AuditResource; id: string; label: string; patientId: string },
  meta: RequestMeta,
): Promise<SignedUrl> {
  await getDb().$transaction((tx) =>
    writeAudit(
      tx,
      { action: 'download', resource: subject.resource, resourceId: subject.id, resourceLabel: subject.label, performedById: auth.userId, changes: { fileId: file.id, fileName: file.fileName, patientId: subject.patientId, role: auth.role } },
      meta,
    ),
  );
  const signed = await getStorage().signedUrl(file, { disposition: defaultDisposition(file.mimeType) });
  return { signedUrl: signed.url, expiresIn: signed.expiresIn, fileName: file.fileName, contentType: file.mimeType };
}
