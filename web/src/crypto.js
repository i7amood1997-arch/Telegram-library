// Decryption of library.enc. Shared by the browser app and the Node round-trip test, so it
// is plain JavaScript using only Web Crypto + DecompressionStream (available in both).
// Format: see pipeline/crypto.py.

const encoder = new TextEncoder();

/** @param {string} s */
export function b64decode(s) {
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  // In slices: the library is tens of megabytes, and phones must not hold a second full copy.
  const step = 1 << 20;
  let at = 0;
  for (let i = 0; i < s.length; i += step) {
    const part = atob(s.slice(i, i + step));
    for (let k = 0; k < part.length; k++) out[at++] = part.charCodeAt(k);
  }
  return out;
}

/** @param {Uint8Array} bytes */
export function b64encode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

/**
 * @param {string} text
 * @returns {{v: number, iter: number, salt: Uint8Array, saltB64: string, iv: Uint8Array,
 *   ct: Uint8Array, slots: {iv: Uint8Array, wk: Uint8Array}[]}}
 */
export function parseEnvelope(text) {
  const env = JSON.parse(text);
  if ((env.v !== 1 && env.v !== 2) || env.kdf !== 'pbkdf2-sha256') {
    throw new Error('Unsupported data format');
  }
  return {
    v: env.v,
    iter: env.iter,
    salt: b64decode(env.salt),
    saltB64: env.salt,
    iv: b64decode(env.iv),
    ct: b64decode(env.ct),
    slots: (env.slots || []).map((/** @type {{iv: string, wk: string}} */ s) => ({
      iv: b64decode(s.iv),
      wk: b64decode(s.wk),
    })),
  };
}

/**
 * Derive the raw 256-bit AES key from the password.
 * @param {string} password @param {Uint8Array} salt @param {number} iterations
 */
export async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    256,
  );
  return new Uint8Array(bits);
}

/** @param {Uint8Array} raw */
function aesKey(raw) {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
}

/**
 * Decrypt an envelope with the key derived from a password. Throws on a wrong key.
 * v1: the derived key encrypts the data directly.
 * v2: the derived key unwraps the content key from one of the password slots.
 * @param {ReturnType<typeof parseEnvelope>} env @param {Uint8Array} rawKey
 */
export async function decryptWithKey(env, rawKey) {
  let dataKey = await aesKey(rawKey);
  if (env.v === 2) {
    let contentKey = null;
    for (const slot of env.slots) {
      try {
        const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: slot.iv }, dataKey, slot.wk);
        contentKey = new Uint8Array(raw);
        break;
      } catch {
        // not this slot
      }
    }
    if (!contentKey) throw new Error('Wrong password');
    dataKey = await aesKey(contentKey);
  }
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: env.iv }, dataKey, env.ct);
  const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(stream).text());
}
