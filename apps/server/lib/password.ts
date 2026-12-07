/** Check a password against a bcrypt hash. Bun.password reads the $2a$/$2b$
 *  hashes bcryptjs produced, so existing ADMIN_PASSWORD_HASH values keep
 *  working. A malformed hash counts as a mismatch, never an error. */
export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash, "bcrypt").catch(() => false);
}
