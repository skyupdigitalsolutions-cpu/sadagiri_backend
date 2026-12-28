import { randomInt } from 'node:crypto';
import { logger } from '../../common/logger';
import { enqueue } from '../../jobs/queue';

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '@#$%&*!?';
const ALL = UPPER + LOWER + DIGITS + SYMBOLS;

const pick = (set: string) => set[randomInt(set.length)] as string;

/**
 * Temporary password for an account an admin creates ("generate a password"): 12 characters with every
 * class the password rule asks for, no look-alike characters (0/O, 1/l/I), from a CSPRNG.
 */
export function generatePassword(length = 12): string {
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < length) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j] as string, chars[i] as string];
  }
  return chars.join('');
}

/** Sends the temporary password by SMS after the account is committed. A failure is logged, never thrown. */
export function sendWelcomeSms(to: string, name: string, password: string): void {
  enqueue('sms.send', { to, template: 'welcome', params: { name, password }, language: 'en' }).catch((err: unknown) =>
    logger.error({ err, to }, 'could not queue the welcome SMS'),
  );
}
