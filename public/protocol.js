export const MAX_TEXT = 2000;
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function normalizeId(value) {
  const raw = typeof value === 'string' ? value.trim().toUpperCase().replace(/[-\s]/g, '') : '';
  if (!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(raw)) return '';
  return raw.match(/.{4}/g).join('-');
}

export function generateId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return normalizeId(Array.from(bytes, byte => alphabet[byte & 31]).join(''));
}

export function isUuid(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}
