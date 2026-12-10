import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Криптопримитивы шифрования при хранении (encryption at rest).
 *
 * Схема: мастер-ключ 32 байта приходит из окружения (`APP_MASTER_KEY`,
 * Base64) и никогда не хранится рядом с данными. Для каждой цели (топология,
 * журнал аудита, псевдонимизация) выводится отдельный ключ HKDF-SHA-256,
 * поэтому компрометация одной производной не затрагивает остальные. Данные
 * шифруются AES-256-GCM: случайный 96-битный nonce, тег целостности 128 бит,
 * AAD привязывает шифротекст к назначению (purpose) и версии ключа (keyId) —
 * конверт нельзя переиспользовать для другой цели или подменить ключ.
 * Ротация: `APP_PREVIOUS_MASTER_KEY` + `APP_PREVIOUS_MASTER_KEY_ID` позволяют
 * читать данные прежним ключом; перешифрование делают модули хранения.
 */
const ENVELOPE_FORMAT = 'network-topology-encrypted-v1';
const ALGORITHM = 'AES-256-GCM';
const AAD_PREFIX = 'network-topology';

export interface EncryptedEnvelope {
  format: typeof ENVELOPE_FORMAT;
  algorithm: typeof ALGORITHM;
  purpose: string;
  keyId: string;
  nonce: string;
  tag: string;
  ciphertext: string;
}

interface KeyEntry {
  id: string;
  masterKey: Buffer;
}

const parseMasterKey = (name: string): Buffer | undefined => {
  const value = process.env[name];
  if (!value) return undefined;
  const key = Buffer.from(value, 'base64');
  if (key.byteLength !== 32 || key.toString('base64') !== value) {
    throw new Error(`${name} must be a canonical base64-encoded 32-byte key`);
  }
  return key;
};

const validateKeyId = (value: string, name: string): string => {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) {
    throw new Error(`${name} must contain 1-64 letters, digits, dots, underscores or hyphens`);
  }
  return value;
};

const getKeyRing = (): { current: KeyEntry; entries: Map<string, KeyEntry> } => {
  const currentKey = parseMasterKey('APP_MASTER_KEY');
  if (!currentKey) {
    throw new Error('APP_MASTER_KEY is required; provide it through the deployment secret store');
  }
  const current: KeyEntry = {
    id: validateKeyId(process.env.APP_MASTER_KEY_ID ?? 'v1', 'APP_MASTER_KEY_ID'),
    masterKey: currentKey,
  };
  const entries = new Map([[current.id, current]]);

  const previousKey = parseMasterKey('APP_PREVIOUS_MASTER_KEY');
  const previousKeyId = process.env.APP_PREVIOUS_MASTER_KEY_ID;
  if (previousKey || previousKeyId) {
    if (!previousKey || !previousKeyId) {
      throw new Error('APP_PREVIOUS_MASTER_KEY and APP_PREVIOUS_MASTER_KEY_ID must be configured together');
    }
    const previous: KeyEntry = {
      id: validateKeyId(previousKeyId, 'APP_PREVIOUS_MASTER_KEY_ID'),
      masterKey: previousKey,
    };
    if (entries.has(previous.id)) throw new Error('Current and previous key IDs must be different');
    entries.set(previous.id, previous);
  }

  return { current, entries };
};

const derivePurposeKey = (masterKey: Buffer, purpose: string): Buffer =>
  Buffer.from(hkdfSync(
    'sha256',
    masterKey,
    Buffer.from('network-topology-key-derivation-v1'),
    Buffer.from(`${AAD_PREFIX}:${purpose}:v1`),
    32,
  ));

export const getCurrentKeyId = (): string => getKeyRing().current.id;

export const deriveCurrentKey = (purpose: string): Buffer => {
  const { current } = getKeyRing();
  return derivePurposeKey(current.masterKey, purpose);
};

export const encryptString = (plaintext: string, purpose: string): EncryptedEnvelope => {
  const { current } = getKeyRing();
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivePurposeKey(current.masterKey, purpose), nonce);
  cipher.setAAD(Buffer.from(`${AAD_PREFIX}:${purpose}:${current.id}`));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  return {
    format: ENVELOPE_FORMAT,
    algorithm: ALGORITHM,
    purpose,
    keyId: current.id,
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
};

export const isEncryptedEnvelope = (value: unknown): value is EncryptedEnvelope =>
  typeof value === 'object' && value !== null &&
  (value as EncryptedEnvelope).format === ENVELOPE_FORMAT &&
  (value as EncryptedEnvelope).algorithm === ALGORITHM &&
  typeof (value as EncryptedEnvelope).purpose === 'string' &&
  typeof (value as EncryptedEnvelope).keyId === 'string' &&
  typeof (value as EncryptedEnvelope).nonce === 'string' &&
  typeof (value as EncryptedEnvelope).tag === 'string' &&
  typeof (value as EncryptedEnvelope).ciphertext === 'string';

export const decryptString = (
  envelope: EncryptedEnvelope,
  expectedPurpose: string,
): { plaintext: string; keyId: string } => {
  if (envelope.purpose !== expectedPurpose) throw new Error('Encrypted data purpose does not match');
  const { entries } = getKeyRing();
  const entry = entries.get(envelope.keyId);
  if (!entry) throw new Error(`No configured key is available for encrypted data key ID "${envelope.keyId}"`);

  const nonce = Buffer.from(envelope.nonce, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  if (nonce.byteLength !== 12 || tag.byteLength !== 16) {
    throw new Error('Encrypted data envelope is invalid');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    derivePurposeKey(entry.masterKey, expectedPurpose),
    nonce,
  );
  decipher.setAAD(Buffer.from(`${AAD_PREFIX}:${expectedPurpose}:${entry.id}`));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
  return { plaintext, keyId: entry.id };
};
