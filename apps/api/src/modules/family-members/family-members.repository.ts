import type { Db, Tx } from '../../config/database';
import type { Sort } from '../../common/schemas';
import type { Prisma } from '../../generated/prisma/client';
import type { AccountStatus, Relationship } from '../../generated/prisma/enums';

type Client = Db | Tx;

/** A family account is listed with its current request or link (pending, active, or the rejected request). */
const LISTED_LINKS = { status: { in: ['pending', 'active', 'rejected'] } } satisfies Prisma.FamilyLinkWhereInput;

export const familyMemberSelect = {
  id: true,
  name: true,
  mobile: true,
  email: true,
  accountStatus: true,
  createdAt: true,
  approvedAt: true,
  governmentIdType: true,
  governmentIdLast4: true,
  rejectionReason: true,
  familyLinks: {
    where: LISTED_LINKS,
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: {
      status: true,
      relationship: true,
      rejectionReason: true,
      patient: { select: { id: true, name: true } },
      relationshipProof: { select: { fileName: true } },
    },
  },
} as const satisfies Prisma.UserSelect;
export type FamilyMemberRow = Prisma.UserGetPayload<{ select: typeof familyMemberSelect }>;

export type FamilySortField = 'name' | 'status' | 'registered';

export const familyMembersRepository = {
  async list(db: Client, f: { search: string; status?: AccountStatus; relationship?: Relationship }, sort: Sort<FamilySortField>, page: number, limit: number) {
    const digits = f.search.replace(/\D/g, '');
    const where: Prisma.UserWhereInput = {
      role: 'family',
      // Unlinked accounts (link removed) are no longer family members of anyone.
      familyLinks: { some: { ...LISTED_LINKS, ...(f.relationship ? { relationship: f.relationship } : {}) } },
      ...(f.status ? { accountStatus: f.status } : {}),
      ...(f.search
        ? {
            OR: [
              { name: { contains: f.search, mode: 'insensitive' } },
              { familyLinks: { some: { ...LISTED_LINKS, patient: { name: { contains: f.search, mode: 'insensitive' } } } } },
              ...(digits.length >= 4 ? [{ mobile: { contains: digits } }] : []),
            ],
          }
        : {}),
    };
    const orderBy: Prisma.UserOrderByWithRelationInput[] =
      sort.field === 'name' ? [{ name: sort.dir }] : sort.field === 'status' ? [{ accountStatus: sort.dir }, { name: 'asc' }] : [{ createdAt: sort.dir }];
    const [rows, total] = await Promise.all([
      db.user.findMany({ where, orderBy, skip: (page - 1) * limit, take: limit, select: familyMemberSelect }),
      db.user.count({ where }),
    ]);
    return { rows, total };
  },

  findMember(db: Client, id: string) {
    return db.user.findFirst({ where: { id, role: 'family' }, select: familyMemberSelect });
  },

  findAddress(db: Client, id: string) {
    return db.user.findFirst({ where: { id, role: 'family' }, select: { addressStreet: true, addressCity: true, addressState: true, addressPincode: true } });
  },

  findPatient(db: Client, id: string) {
    return db.patient.findUnique({
      where: { id },
      select: { id: true, name: true, status: true, familyLinks: { where: { status: { in: ['pending', 'active'] } }, take: 1, select: { familyUser: { select: { name: true } } } } },
    });
  },
};
