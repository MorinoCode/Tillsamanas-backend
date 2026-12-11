/**
 * Contract test for validation errors returned by the API.
 *
 *   cd backend && npm run test:error-dto
 *
 * Zod major upgrades change issue internals (v4 added `origin`, `format` and
 * regex `pattern`). Clients should keep receiving only `{ path, message }`.
 * This test runs the real middleware and needs no database or server.
 */
import assert from 'node:assert/strict';
import { z } from 'zod';
import { errorHandler } from '../../src/middlewares/error';

const schema = z.object({
  email: z.string().trim().email('Invalid email address'),
  age: z.coerce.number().int().min(16, 'You must be at least 16'),
});

const parsed = schema.safeParse({ email: 'not-an-email', age: 12 });
assert.equal(parsed.success, false);
if (parsed.success) process.exit(1);

interface MockBody {
  success: boolean;
  message: string;
  errors: Array<{ path: Array<string | number>; message: string }>;
}
const res = {
  statusCode: 0,
  body: undefined as MockBody | undefined,
  status(code: number) {
    this.statusCode = code;
    return this;
  },
  json(body: MockBody) {
    this.body = body;
    return this;
  },
};
const req = { method: 'POST', originalUrl: '/api/v1/auth/register' };

errorHandler(
  parsed.error,
  req as unknown as Parameters<typeof errorHandler>[1],
  res as unknown as Parameters<typeof errorHandler>[2],
  () => {}
);

assert.equal(res.statusCode, 400);
assert.ok(res.body);
assert.equal(res.body.success, false);
assert.equal(res.body.message, 'Validation failed');
assert.ok(Array.isArray(res.body.errors));

const serialized = JSON.stringify(res.body);
for (const field of ['pattern', 'origin', 'format', 'expected', 'received']) {
  assert.equal(
    serialized.includes(`"${field}"`),
    false,
    `validation response leaked Zod field: ${field}`
  );
}

const emailIssue = res.body.errors.find((issue) => issue.path[0] === 'email');
assert.ok(emailIssue, 'email issue is missing');
assert.deepEqual(Object.keys(emailIssue).sort(), ['message', 'path']);
assert.equal(emailIssue.message, 'Invalid email address');

const ageIssue = res.body.errors.find((issue) => issue.path[0] === 'age');
assert.ok(ageIssue, 'age issue is missing');
assert.equal(ageIssue.message, 'You must be at least 16');

console.log(
  '✓ validation errors expose only { path, message } and preserve custom messages'
);
