import { beforeEach, describe, expect, it } from 'vitest';
import { checkInput, seedProduction } from '../../prisma/seed/seed-prod';
import { APP_DEFAULTS, SYSTEM_DEFAULTS } from '../../src/modules/settings/settings.defaults';
import { verifyPassword } from '../../src/modules/auth/password';
import { fakeDb, resetFakeDb } from '../helpers/fake-db';

const GOOD = { PROD_SUPER_ADMIN_MOBILE: '+919812345678', PROD_SUPER_ADMIN_NAME: 'Operations Lead', PROD_SUPER_ADMIN_PASSWORD: 'Kx7!mQ2#vR9p' };
const db = fakeDb as unknown as Parameters<typeof seedProduction>[0];
/** First argument of the n-th call of a fake-DB mock. */
const argOf = <T>(fn: { mock: { calls: unknown[][] } }, n = 0) => fn.mock.calls[n]![0] as T;
type CreateUserArgs = { data: { name: string; mobile: string; role: string; accountStatus: string; passwordHash: string } };
type CreateSettingArgs = { data: Array<{ key: string; value: { contacts?: unknown } }> };
beforeEach(() => resetFakeDb());

describe('production seed', () => {
  it('validates the environment: Indian mobile, name, a strong non-example password', () => {
    expect(checkInput(GOOD).problems).toEqual([]);
    expect(checkInput({}).problems).toHaveLength(3);
    expect(checkInput({ ...GOOD, PROD_SUPER_ADMIN_MOBILE: '9812345678' }).problems[0]).toMatch(/E\.164/);
    expect(checkInput({ ...GOOD, PROD_SUPER_ADMIN_PASSWORD: 'Short1!' }).problems[0]).toMatch(/12 characters/);
    expect(checkInput({ ...GOOD, PROD_SUPER_ADMIN_PASSWORD: 'alllowercase123!' }).problems[0]).toMatch(/upper and lower/);
    expect(checkInput({ ...GOOD, SEED_SUPER_ADMIN_PASSWORD: GOOD.PROD_SUPER_ADMIN_PASSWORD }).problems[0]).toMatch(/development or example/);
    // Problems never echo the password.
    expect(checkInput({ ...GOOD, PROD_SUPER_ADMIN_PASSWORD: 'weakpassword' }).problems.join(' ')).not.toContain('weakpassword');
  });

  it('creates only the super admin (Argon2id hash) and the two settings rows', async () => {
    const lines: string[] = [];
    await seedProduction(db, checkInput(GOOD).input!, (l) => lines.push(l));
    expect(fakeDb.user.create).toHaveBeenCalledTimes(1);
    const { data } = argOf<CreateUserArgs>(fakeDb.user.create);
    expect(data).toMatchObject({ name: 'Operations Lead', mobile: '+919812345678', role: 'super_admin', accountStatus: 'active' });
    expect(data.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(data.passwordHash, GOOD.PROD_SUPER_ADMIN_PASSWORD)).toBe(true);
    expect(fakeDb.setting.createMany.mock.calls.map(([a]) => a)).toEqual([
      { data: [{ key: 'system', value: { ...SYSTEM_DEFAULTS } }], skipDuplicates: true },
      { data: [{ key: 'app', value: APP_DEFAULTS }], skipDuplicates: true },
    ]);
    // Nothing else is written: no patients, families, visits or staff.
    for (const model of ['patient', 'visit', 'carePlan', 'familyLink', 'careUpdate'] as const) {
      expect(fakeDb[model].create).not.toHaveBeenCalled();
      expect(fakeDb[model].createMany).not.toHaveBeenCalled();
    }
    expect(lines.join('\n')).not.toContain(GOOD.PROD_SUPER_ADMIN_PASSWORD);
  });

  it('running it again never resets an existing super admin password', async () => {
    fakeDb.user.findUnique.mockResolvedValue({ id: 'u1', role: 'super_admin' });
    fakeDb.setting.createMany.mockResolvedValue({ count: 0 });
    const lines: string[] = [];
    await seedProduction(db, checkInput(GOOD).input!, (l) => lines.push(l));
    expect(fakeDb.user.create).not.toHaveBeenCalled();
    expect(fakeDb.user.update).not.toHaveBeenCalled();
    expect(fakeDb.user.upsert).not.toHaveBeenCalled();
    expect(lines).toContain('Settings "system" already exist (kept)');
  });

  it('refuses a mobile that belongs to a non-admin account', async () => {
    fakeDb.user.findUnique.mockResolvedValue({ id: 'u2', role: 'family' });
    await expect(seedProduction(db, checkInput(GOOD).input!, () => undefined)).rejects.toThrow(/already belongs to a family account/);
  });

  it('support contacts come from SEED_CONTACT_*', async () => {
    await seedProduction(db, checkInput({ ...GOOD, SEED_CONTACT_HELPLINE: '+918000000001' }).input!, () => undefined);
    expect(argOf<CreateSettingArgs>(fakeDb.setting.createMany, 1).data[0]!.value.contacts).toEqual({ adminDesk: '', helpline: '+918000000001', emergency: '108' });
  });
});
