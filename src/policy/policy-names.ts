const INVISIBLE_POLICY_TEXT = /[\p{Cc}\p{Cf}\p{Z}\p{White_Space}]/u;

export function isPolicyIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const normalized = value.normalize('NFC');
  return normalized.length > 0 && normalized === value && !INVISIBLE_POLICY_TEXT.test(normalized);
}

export function isPolicyFieldName(value: unknown): value is string {
  return isPolicyIdentifier(value) && value !== 'prototype' && !Object.hasOwn(Object.prototype, value);
}
