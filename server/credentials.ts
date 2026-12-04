import * as argon2 from 'argon2';
import type { Account } from '../src/types/access';

const readIntegerOption = (
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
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
  memoryCost: readIntegerOption('ARGON2_MEMORY_KIB', 65_536, 19_456, 262_144),
  timeCost: readIntegerOption('ARGON2_TIME_COST', 3, 2, 10),
  parallelism: readIntegerOption('ARGON2_PARALLELISM', 1, 1, 4),
  hashLength: 32,
});

let passwordHashes: Promise<Map<string, string>> | undefined;

const getPasswordHashes = (accounts: Account[]): Promise<Map<string, string>> => {
  if (!passwordHashes) {
    passwordHashes = (async () => {
      const demoPassword = process.env.DEMO_PASSWORD;
      if (!demoPassword) {
        throw Object.assign(new Error('Пароль демо-учётных записей не настроен'), {
          status: 503,
          auditAction: 'api.request_failed' as const,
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
