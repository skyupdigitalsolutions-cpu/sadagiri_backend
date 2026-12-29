import type { AccountDocument, AccountDocumentKind, SignedUrl } from '@fc/contracts';
import { getDb, type Db, type Tx } from '../../config/database';
import { env } from '../../config/env';
import { writeAudit } from '../../common/audit';
import type { AuthContext, RequestMeta } from '../../common/context';
import { AppError, notFound } from '../../common/errors';
import type { Prisma } from '../../generated/prisma/client';
import type { Role, UploadContext } from '../../generated/prisma/enums';
import type { AccountKind } from './account-lifecycle';
import { defaultDisposition, getStorage, storedFileSelect, type StoredFileRef } from '../../infra/storage/storage';

/**
 * The documents an applicant uploaded at registration, as admins review them (spec 2.1, 2.2, 2.4, 8A.2):
 * - family: government ID (`users.government_id_upload_id`) and proof of relationship (the current
 *   family link's `relationship_proof_upload_id`);
 * - caretaker, nurse, doctor: government ID.
 *
 * Detail responses list them without links. A link is signed only when an admin opens one (`open`), lasts at
 * most 5 minutes, and an audit row (who, whose, which kind, when) is written first. The ID number itself is
 * never read here; only its last four digits are ever shown.
 */
const ROLES: Record<AccountKind, Role[]> = { staff: ['caretaker', 'nurse', 'doctor'], family: ['family'] };
/** Which documents each kind of account has, in display order. */
export const DOCUMENT_KINDS: Record<AccountKind, readonly AccountDocumentKind[]> = { staff: ['id_document'], family: ['id_document', 'relationship_proof'] };
/** The upload context a document must have been uploaded with. */
const CONTEXT: Record<AccountDocumentKind, UploadContext> = { id_document: 'id_document', relationship_proof: 'relationship_proof' };
/** Signed document links never outlive this, whatever FILE_URL_TTL_SECONDS says. */
export const DOCUMENT_URL_MAX_SECONDS = 300;

const uploadSelect = { ...storedFileSelect, sizeBytes: true, createdAt: true, ownerId: true, context: true } as const satisfies Prisma.UploadSelect;
type UploadRow = Prisma.UploadGetPayload<{ select: typeof uploadSelect }>;

/** Same listed link as the family list and detail: the newest pending, active or rejected request. */
const CURRENT_LINK = { where: { status: { in: ['pending', 'active', 'rejected'] } }, orderBy: { createdAt: 'desc' }, take: 1 } as const satisfies Prisma.User$familyLinksArgs;

export const accountDocumentsSelect = {
  id: true,
  name: true,
  role: true,
  createdById: true,
  governmentIdUpload: { select: uploadSelect },
  familyLinks: { ...CURRENT_LINK, select: { relationshipProof: { select: uploadSelect } } },
} as const satisfies Prisma.UserSelect;
type DocumentsRow = Prisma.UserGetPayload<{ select: typeof accountDocumentsSelect }>;

async function loadRow(db: Db | Tx, kind: AccountKind, id: string): Promise<DocumentsRow | null> {
  return db.user.findFirst({ where: { id, role: { in: ROLES[kind] } }, select: accountDocumentsSelect });
}

/** The upload behind one document, or null. A file that isn't the person's own, or has another context, doesn't count. */
function uploadOf(row: DocumentsRow, doc: AccountDocumentKind): UploadRow | null {
  const upload = doc === 'id_document' ? row.governmentIdUpload : (row.familyLinks[0]?.relationshipProof ?? null);
  if (!upload || upload.ownerId !== row.id || upload.context !== CONTEXT[doc]) return null;
  return upload;
}

/** Self-registered = created through a registration form, not by an admin (who sets created_by_id). */
export const isSelfRegistered = (row: { createdById: string | null }): boolean => row.createdById === null;

/** The document list of a loaded row: required for self-registered applicants; no links. */
export function documentsOf(kind: AccountKind, row: DocumentsRow): AccountDocument[] {
  const required = isSelfRegistered(row);
  return DOCUMENT_KINDS[kind].map((doc) => {
    const u = uploadOf(row, doc);
    return {
      kind: doc,
      required,
      file: u ? { fileName: u.fileName, fileType: u.mimeType, fileSize: u.sizeBytes, uploadedAt: u.createdAt.toISOString() } : null,
    };
  });
}

/** Required documents that are missing (empty for admin-created accounts). */
export function missingDocuments(kind: AccountKind, row: DocumentsRow): AccountDocumentKind[] {
  return documentsOf(kind, row)
    .filter((d) => d.required && !d.file)
    .map((d) => d.kind);
}

export const accountDocuments = {
  /** Documents of one account (detail responses). Unknown id → null. */
  async list(kind: AccountKind, id: string): Promise<{ selfRegistered: boolean; documents: AccountDocument[] } | null> {
    const row = await loadRow(getDb(), kind, id);
    return row ? { selfRegistered: isSelfRegistered(row), documents: documentsOf(kind, row) } : null;
  },

  /**
   * Inside the approve transaction: refuses with DOCUMENTS_MISSING when a self-registered applicant's required
   * document is missing. Admin-created accounts pass, as before.
   */
  async assertComplete(tx: Tx, kind: AccountKind, id: string): Promise<void> {
    const row = await loadRow(tx, kind, id);
    if (!row) throw notFound();
    const missing = missingDocuments(kind, row);
    if (missing.length) {
      throw new AppError('DOCUMENTS_MISSING', 'A required document has not been uploaded', { details: { missing } });
    }
  },

  /**
   * GET /family-members/:id/documents/:kind and GET /caretakers/:id/documents/:kind (admin, super admin).
   * Unknown account, a kind this account doesn't have, or no file → 404. The audit row is written before the
   * link is signed: no link is handed out without one. Neither the link nor the ID number is recorded.
   */
  async open(auth: AuthContext, kind: AccountKind, id: string, doc: string, meta: RequestMeta): Promise<SignedUrl> {
    const db = getDb();
    const allowed = DOCUMENT_KINDS[kind] as readonly string[];
    if (!allowed.includes(doc)) throw notFound();
    const document = doc as AccountDocumentKind;
    const row = await loadRow(db, kind, id);
    if (!row) throw notFound();
    const upload = uploadOf(row, document);
    if (!upload) throw notFound();

    await db.$transaction((tx) =>
      writeAudit(
        tx,
        {
          action: 'download',
          resource: 'user',
          resourceId: row.id,
          resourceLabel: row.name,
          performedById: auth.userId,
          changes: { document, uploadId: upload.id, subjectRole: row.role, role: auth.role },
        },
        meta,
      ),
    );
    const file: StoredFileRef = { id: upload.id, storageKey: upload.storageKey, mimeType: upload.mimeType, fileName: upload.fileName, thumbnailKey: upload.thumbnailKey };
    const signed = await getStorage().signedUrl(file, { disposition: defaultDisposition(file.mimeType), expiresIn: Math.min(env.FILE_URL_TTL_SECONDS, DOCUMENT_URL_MAX_SECONDS), exact: true });
    return { signedUrl: signed.url, expiresIn: Math.min(signed.expiresIn, DOCUMENT_URL_MAX_SECONDS), fileName: file.fileName, contentType: file.mimeType };
  },
};
