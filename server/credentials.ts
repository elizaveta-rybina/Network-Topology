import * as argon2 from 'argon2';
import type { Account } from '../src/types/access';
import { apiError } from './apiErrors';

/**
 * Пароли демо-учётных записей хешируются Argon2id с индивидуальной солью;
 * хеши и пароль существуют только в памяти серверного процесса и никогда
 * не передаются в браузер или журнал. Параметры хеширования ограничены
 * диапазонами, чтобы неверно настроенное окружение не ослабляло хеш.
 */
interface IntegerOptionLimits {
  name: string;
  fallback: number;
  minimum: number;
  maximum: number;
}

const readIntegerOption = (
  { name, fallback, minimum, maximum }: IntegerOptionLimits,
): number => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
};

const getArgon2Options = (): argon2.Options => ({
  type: argon2.argon2id,
  memoryCost: readIntegerOption({
    name: 'ARGON2_MEMORY_KIB',
    fallback: 65_536,
    minimum: 19_456,
    maximum: 262_144,
  }),
  timeCost: readIntegerOption({
    name: 'ARGON2_TIME_COST',
    fallback: 3,
    minimum: 2,
    maximum: 10,
  }),
  parallelism: readIntegerOption({
    name: 'ARGON2_PARALLELISM',
    fallback: 1,
    minimum: 1,
    maximum: 4,
  }),
  hashLength: 32,
});

let passwordHashes: Promise<Map<string, string>> | undefined;

const getPasswordHashes = (accounts: Account[]): Promise<Map<string, string>> => {
  if (!passwordHashes) {
    passwordHashes = (async () => {
      const demoPassword = process.env.DEMO_PASSWORD;
      if (!demoPassword) {
        throw apiError('Пароль демо-учётных записей не настроен', {
          status: 503,
          auditAction: 'api.request_failed',
          auditReason: 'CREDENTIALS_NOT_CONFIGURED',
        });
      }
      const hashes = new Map<string, string>();
      const options = getArgon2Options();
      for (const account of accounts) {
        hashes.set(account.id, await argon2.hash(demoPassword, options));
      }
      return hashes;
    })();
  }
  return passwordHashes;
};

export const verifyAccountPassword = async (
  account: Account,
  password: string,
  accounts: Account[],
): Promise<boolean> => {
  const hashes = await getPasswordHashes(accounts);
  const passwordHash = hashes.get(account.id);
  return passwordHash ? argon2.verify(passwordHash, password) : false;
};
