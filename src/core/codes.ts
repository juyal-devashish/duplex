// Room codes, tokens and keys. All randomness comes from crypto.getRandomValues,
// which exists in both Workers and Node.

/** No 0/O, 1/I/L, so a code read aloud or retyped by a model survives. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const SECRET_ALPHABET =
  "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const CODE_LENGTH = 6;

function randomString(alphabet: string, length: number): string {
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    const bytes = new Uint8Array(length * 2);
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

export function newRoomCode(): string {
  return randomString(CODE_ALPHABET, CODE_LENGTH);
}

export function newSecret(length = 24): string {
  return randomString(SECRET_ALPHABET, length);
}

/** A participant token names its room, so the Worker can route it. */
export function newParticipantToken(code: string): string {
  return `${code}.${newSecret()}`;
}

/** Accepts what a person or model might type: lowercase, spaces, dashes. */
export function normalizeCode(input: string): string | null {
  const cleaned = input.toUpperCase().replace(/[\s-]/g, "");
  if (cleaned.length !== CODE_LENGTH) return null;
  for (const ch of cleaned) if (!CODE_ALPHABET.includes(ch)) return null;
  return cleaned;
}

export function codeFromToken(token: string): string | null {
  const dot = token.indexOf(".");
  if (dot < 0) return null;
  return normalizeCode(token.slice(0, dot));
}

/** Constant-time string comparison, so token checks don't leak by timing. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
