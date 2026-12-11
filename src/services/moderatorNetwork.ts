import type { Request } from 'express';
import { isIP } from 'node:net';
import { config } from '../config';

export function normalizeIp(value: string | undefined): string {
  return (value || '').trim().replace(/^::ffff:/i, '').toLowerCase();
}

function ipv4ToInt(value: string): number | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    result = (result << 8) + octet;
  }
  return result >>> 0;
}

function ipv6ToBigInt(value: string): bigint | null {
  let normalized = normalizeIp(value).split('%')[0];
  if (!normalized.includes(':')) return null;
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    const ipv4 = normalized
      .slice(lastColon + 1)
      .split('.')
      .map(Number);
    if (ipv4.length !== 4 || ipv4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return null;
    }
    normalized = `${normalized.slice(0, lastColon + 1)}${((ipv4[0] << 8) | ipv4[1]).toString(16)}:${(
      (ipv4[2] << 8) |
      ipv4[3]
    ).toString(16)}`;
  }
  const sections = normalized.split('::');
  if (sections.length > 2) return null;
  const [head, tail] = sections;
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0 || (normalized.includes('::') && missing < 1)) return null;
  const parts = [...headParts, ...Array(missing).fill('0'), ...tailParts];
  let result = 0n;
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    result = (result << 16n) + BigInt(parseInt(part, 16));
  }
  return result;
}

export function matchesRule(ip: string, rule: string): boolean {
  const normalizedIp = normalizeIp(ip);
  const normalizedRule = normalizeIp(rule);
  if (normalizedIp === normalizedRule) return true;

  const [network, bitsRaw] = normalizedRule.split('/');
  if (!bitsRaw) return false;
  const bits = Number(bitsRaw);
  if (normalizedRule.includes(':')) {
    if (!Number.isInteger(bits) || bits < 0 || bits > 128) return false;
    const address = ipv6ToBigInt(normalizedIp);
    const base = ipv6ToBigInt(network);
    if (address === null || base === null) return false;
    const allBits = (1n << 128n) - 1n;
    const mask = bits === 0 ? 0n : allBits ^ ((1n << BigInt(128 - bits)) - 1n);
    return (address & mask) === (base & mask);
  }
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const address = ipv4ToInt(normalizedIp);
  const base = ipv4ToInt(network);
  if (address === null || base === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (address & mask) === (base & mask);
}

export function isTrustedModerationProxy(ip: string): boolean {
  return config.moderationTrustedProxyIps.some((rule) => matchesRule(ip, rule));
}

/**
 * The client IP used for moderation authorization and audit.
 *
 * `req.ip` follows Express's global trust-proxy setting and is not safe for an
 * allowlist: a caller that reaches the backend directly can supply a spoofed
 * X-Forwarded-For. Here the header is read only when the TCP socket is one of
 * the explicitly configured reverse proxies. Otherwise the socket address is
 * authoritative, and direct access cannot pass the operator allowlist by
 * claiming another address.
 */
export function getModeratorClientIp(req: Request): string {
  const socketIp = normalizeIp(req.socket.remoteAddress);
  if (!socketIp || !isIP(socketIp)) return socketIp;
  if (!isTrustedModerationProxy(socketIp)) return socketIp;

  const forwarded = req.headers['x-forwarded-for'];
  const value = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
  if (!value) return socketIp;
  // nginx appends the real peer to X-Forwarded-For. The right-most address is
  // the one the trusted proxy observed; addresses to its left are user input.
  const candidate = normalizeIp(value.split(',').at(-1));
  return isIP(candidate) ? candidate : socketIp;
}

export function isModeratorIpAllowed(ip: string | undefined): boolean {
  if (!ip) return false;
  if (config.moderationIpAllowlist.length > 0) {
    return config.moderationIpAllowlist.some((rule) => matchesRule(ip, rule));
  }
  if (config.isProduction) return false;
  return ['127.0.0.1', '::1', 'localhost'].some((rule) => matchesRule(ip, rule));
}
