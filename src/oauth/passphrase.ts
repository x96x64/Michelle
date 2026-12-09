import crypto from "node:crypto";
import { type Db, deleteMeta, getMeta, setMeta } from "../db.js";

export const MIN_PASSPHRASE_LENGTH = 12;
const DEFAULT_N = 2 ** 17;
const R = 8;
const P = 1;
const KEYLEN = 64;

function scrypt(pass: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(pass.normalize("NFKC"), salt, KEYLEN, { N: n, r, p, maxmem: 512 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

/** Returns "scrypt$N$r$p$salt$hash" (salt and hash base64). */
export async function hashPassphrase(pass: string, n: number = DEFAULT_N): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pass, salt, n, R, P);
  return `scrypt$${n}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassphraseHash(pass: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [n, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  const key = await scrypt(pass, salt, n, r, p);
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

export function hasPassphrase(db: Db): boolean {
  return getMeta(db, "passphrase_hash") !== undefined;
}

export async function setPassphrase(db: Db, pass: string, n?: number): Promise<void> {
  if ([...pass].length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
  }
  setMeta(db, "passphrase_hash", await hashPassphrase(pass, n));
}

export async function checkPassphrase(db: Db, pass: string): Promise<boolean> {
  const stored = getMeta(db, "passphrase_hash");
  if (!stored) return false;
  return verifyPassphraseHash(pass, stored);
}

export function clearPassphrase(db: Db): void {
  deleteMeta(db, "passphrase_hash");
}
