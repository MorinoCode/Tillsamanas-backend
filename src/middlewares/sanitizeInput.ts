import type { NextFunction, Request, Response } from 'express';

// Strip NUL bytes (PostgreSQL rejects \u0000 with 22021), unsafe C0/DEL control
// characters (keeping \t \n \r), and Unicode BiDi override/isolate controls
// that can spoof display direction in mixed Persian/Swedish/English text.
const UNSAFE_CONTROL_AND_BIDI_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;

// Keys that must be dropped to defend against prototype pollution.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Credentials, cryptographic tokens, and push keys must never be altered by
// string normalization; they are verified or hashed verbatim.
const RAW_SECRET_KEYS = new Set([
  'password',
  'currentPassword',
  'newPassword',
  'token',
  'refreshToken',
  'idToken',
  'googleIdToken',
  'appleIdToken',
  'credential',
  'p256dh',
  'auth',
  'fcmToken',
  'secret',
]);

const MAX_DEPTH = 12;

export function sanitizeString(value: string): string {
  return value.replace(UNSAFE_CONTROL_AND_BIDI_RE, '');
}

function sanitizeValue(value: unknown, depth: number, skipStringClean: boolean): unknown {
  if (depth > MAX_DEPTH || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return skipStringClean ? value : sanitizeString(value);
  }
  if (Buffer.isBuffer(value) || value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, skipStringClean));
  }
  if (typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(src)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      out[key] = sanitizeValue(src[key], depth + 1, RAW_SECRET_KEYS.has(key));
    }
    return Object.assign({}, out);
  }
  return value;
}

function sanitizeRecordInPlace(target: Record<string, unknown>): void {
  for (const key of Object.keys(target)) {
    if (FORBIDDEN_KEYS.has(key)) {
      delete target[key];
      continue;
    }
    target[key] = sanitizeValue(target[key], 1, RAW_SECRET_KEYS.has(key));
  }
}

/**
 * Sanitizes parsed request body, query, and route parameters against NUL bytes,
 * unsafe control/BiDi characters, and prototype-pollution keys while preserving
 * raw binary buffers and credential/token fields verbatim.
 */
export function sanitizeInput(req: Request, _res: Response, next: NextFunction): void {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    req.body = sanitizeValue(req.body, 0, false);
  }
  if (req.query && typeof req.query === 'object') {
    sanitizeRecordInPlace(req.query as Record<string, unknown>);
  }
  if (req.params && typeof req.params === 'object') {
    sanitizeRecordInPlace(req.params as Record<string, unknown>);
  }
  next();
}
