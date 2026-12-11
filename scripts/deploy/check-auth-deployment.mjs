#!/usr/bin/env node
/**
 * Release gate for the refresh-cookie deployment boundary.
 *
 * The API tells the website at runtime whether refresh lives in a cookie. That
 * only works when the web and API are same-site (SameSite=Strict) and CORS is
 * allowed to carry credentials. This script reads the effective environment and
 * exits non-zero with an actionable message before a bad pair can ship. It has
 * no npm dependencies so compose/CI can run it before starting a server.
 *
 * The decision itself lives in `src/services/authDeploymentBoundary.mjs`, the
 * same module imported by the production boot guard and the capability code.
 * This file only reads environment/policy and formats the result.
 *
 *   npm run deploy:check
 *   AUTH_REFRESH_COOKIE=1 PUBLIC_WEB_URL=https://www.example.se \
 *     PUBLIC_API_URL=https://api.other-site.se/api/v1 \
 *     CORS_ORIGIN=https://www.example.se node scripts/deploy/check-auth-deployment.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authDeploymentProblems } from '../../src/services/authDeploymentBoundary.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_POLICY_FILE = path.resolve(HERE, '../../src/config/authDeploymentPolicy.json');
const POLICY_FILE = process.env.AUTH_DEPLOYMENT_POLICY_FILE || DEFAULT_POLICY_FILE;
const DEFAULTS = {
  web: 'http://localhost:3344',
  api: 'http://localhost:4000/api/v1',
  cors: [
    'http://localhost:3344',
    'http://127.0.0.1:3344',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ],
};

function readPolicy() {
  try {
    return JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
  } catch (error) {
    console.error(`AUTH_DEPLOYMENT_CHECK=FAIL\n- Cannot read cookie policy at ${POLICY_FILE}: ${error.message}`);
    process.exit(1);
  }
}

function flag(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

const policy = readPolicy();
const cookie = policy.refreshCookie || {};
const cookieMode = flag(process.env.AUTH_REFRESH_COOKIE);
const nodeEnv = (process.env.NODE_ENV || 'development').trim();
const production = nodeEnv === 'production';
// Do not normalize these values: the boot guard receives the same raw env, and
// a trailing slash is an inexact deployment value that must fail closed rather
// than being silently repaired by the gate.
const webOrigin = process.env.PUBLIC_WEB_URL || DEFAULTS.web;
const apiOrigin = process.env.PUBLIC_API_URL || DEFAULTS.api;
// The CORS middleware compares Origin byte-for-byte. Do not normalize these:
// a trailing slash or path is a real browser rejection, not an equivalent form.
const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const effectiveCors = corsOrigins.length > 0 ? corsOrigins : DEFAULTS.cors;

const problems = authDeploymentProblems(
  {
    cookieMode,
    production,
    webOrigin,
    apiOrigin,
    corsOrigins: effectiveCors,
    corsExplicit: corsOrigins.length > 0,
    cookiePolicy: cookie,
  },
  policy
);

if (problems.length > 0) {
  console.error('AUTH_DEPLOYMENT_CHECK=FAIL');
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}

console.log(
  `AUTH_DEPLOYMENT_CHECK=PASS transport=${cookieMode ? 'cookie' : 'body'} web=${webOrigin} api=${apiOrigin} ` +
    `cors=${effectiveCors.join(',')} cookie=${
      cookieMode ? `${cookie.name}; SameSite=${cookie.sameSite}; Secure; HttpOnly; Path=${cookie.path}` : 'off'
    }`
);
