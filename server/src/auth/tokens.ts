import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN_BYTES = 32; // не менее 256 бит энтропии (спецификация 10, раздел 8.1)

/** Генерирует opaque session token. */
export function newSessionToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/** SHA-512 hex от токена — единственное, что попадает в SQLite для новых сессий. */
export function hashToken(token: string): string {
  return createHash('sha512').update(token, 'utf8').digest('hex');
}

/** SHA-256 нужен только для прозрачного обновления сессий, созданных до перехода на SHA-512. */
export function hashLegacyToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Сравнивает Bearer-токен с ожидаемым за постоянное время (раздел 8.2). */
export function tokensEqual(provided: string, expected: string): boolean {
  const a = createHash('sha512').update(provided, 'utf8').digest();
  const b = createHash('sha512').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}
