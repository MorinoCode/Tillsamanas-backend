#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.resolve(HERE, '../..');
const SNAPSHOT_FILE = path.join(BACKEND, 'docs/openapi.snapshot.json');
const COVERAGE_FILE = path.join(BACKEND, 'docs/openapi-coverage.json');
const ALLOWLIST_FILE = path.join(BACKEND, 'docs/openapi-allowlist.json');
const BREAKING_FIXTURE = path.join(HERE, 'fixtures/breaking.json');
const args = new Set(process.argv.slice(2));

function fail(message) {
  console.error(`CONTRACT_FAIL: ${message}`);
  process.exit(1);
}

function sorted(value) {
  return [...value].sort((a, b) => String(a).localeCompare(String(b)));
}

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const key of ['$ref', 'type', 'format', 'nullable']) {
    if (schema[key] !== undefined) out[key] = schema[key];
  }
  if (Array.isArray(schema.enum)) out.enum = [...schema.enum];
  if (Array.isArray(schema.required)) out.required = sorted(schema.required);
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = {};
    for (const key of sorted(Object.keys(schema.properties))) {
      out.properties[key] = normalizeSchema(schema.properties[key]);
    }
  }
  if (schema.items) out.items = normalizeSchema(schema.items);
  if (schema.additionalProperties !== undefined) {
    out.additionalProperties =
      typeof schema.additionalProperties === 'object'
        ? normalizeSchema(schema.additionalProperties)
        : schema.additionalProperties;
  }
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(schema[key])) out[key] = schema[key].map(normalizeSchema);
  }
  return out;
}

function normalizeContent(content) {
  if (!content || typeof content !== 'object') return undefined;
  const out = {};
  for (const media of sorted(Object.keys(content))) {
    const schema = content[media]?.schema;
    out[media] = schema === undefined ? {} : { schema: normalizeSchema(schema) };
  }
  return out;
}

function normalizeParameter(parameter) {
  return {
    name: parameter.name,
    in: parameter.in,
    required: Boolean(parameter.required),
    schema: normalizeSchema(parameter.schema),
  };
}

function normalizeOperation(pathItem, operation) {
  const out = {};
  const parameters = [
    ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : []),
  ]
    .map(normalizeParameter)
    .sort((a, b) => `${a.in}:${a.name}`.localeCompare(`${b.in}:${b.name}`));
  if (parameters.length > 0) out.parameters = parameters;
  if (operation.requestBody) {
    out.requestBody = {
      required: Boolean(operation.requestBody.required),
      content: normalizeContent(operation.requestBody.content),
    };
  }
  if (operation.responses && typeof operation.responses === 'object') {
    out.responses = {};
    for (const code of sorted(Object.keys(operation.responses))) {
      const response = operation.responses[code] || {};
      out.responses[code] = {};
      if (response.content !== undefined) out.responses[code].content = normalizeContent(response.content);
    }
  }
  if (operation.deprecated) out.deprecated = true;
  // Security alternatives are an OR list; sort both the list and each
  // requirement's keys so a reordering is not reported as a contract change.
  if (Array.isArray(operation.security) && operation.security.length > 0) {
    out.security = operation.security
      .map((requirement) =>
        Object.fromEntries(
          Object.entries(requirement).sort(([left], [right]) => left.localeCompare(right))
        )
      )
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  return out;
}

function normalizeContract(swagger) {
  const paths = {};
  for (const routePath of sorted(Object.keys(swagger.paths || {}))) {
    const pathItem = swagger.paths[routePath] || {};
    const methods = {};
    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']) {
      if (pathItem[method]) methods[method] = normalizeOperation(pathItem, pathItem[method]);
    }
    paths[routePath] = methods;
  }
  return {
    formatVersion: 1,
    openapi: swagger.openapi,
    servers: (swagger.servers || []).map((server) => server.url),
    paths,
  };
}

function operationKey(pathValue, method) {
  return `${method.toUpperCase()} ${pathValue}`;
}

function compareSchema(before, after, where, findings, context) {
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return;
  if (before.type !== after.type) {
    findings.push({ kind: 'type-changed', ...context, pointer: where, before: before.type, after: after.type });
  }
  for (const key of ['format', 'nullable']) {
    if (before[key] !== after[key]) {
      findings.push({ kind: `${key}-changed`, ...context, pointer: where, before: before[key], after: after[key] });
    }
  }
  if (JSON.stringify(before.additionalProperties) !== JSON.stringify(after.additionalProperties)) {
    findings.push({ kind: 'additional-properties-changed', ...context, pointer: where });
  }
  if (Array.isArray(before.enum)) {
    if (!Array.isArray(after.enum)) {
      findings.push({ kind: 'enum-removed', ...context, pointer: where });
    } else {
      const afterEnum = new Set(after.enum.map((value) => JSON.stringify(value)));
      for (const value of before.enum) {
        if (!afterEnum.has(JSON.stringify(value))) {
          findings.push({ kind: 'enum-value-removed', ...context, pointer: where, value });
        }
      }
    }
  }
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      findings.push({ kind: 'composition-changed', ...context, pointer: where, keyword: key });
    }
  }
  const beforeRequired = Array.isArray(before.required) ? before.required : [];
  const afterRequired = new Set(Array.isArray(after.required) ? after.required : []);
  const beforeRequiredSet = new Set(beforeRequired);
  for (const field of beforeRequired) {
    if (!afterRequired.has(field)) {
      findings.push({ kind: 'required-removed', ...context, pointer: where, field });
    }
  }
  for (const field of sorted(afterRequired)) {
    if (!beforeRequiredSet.has(field)) {
      findings.push({ kind: 'required-added', ...context, pointer: where, field });
    }
  }
  const beforeProperties = before.properties && typeof before.properties === 'object' ? before.properties : {};
  const afterProperties = after.properties && typeof after.properties === 'object' ? after.properties : {};
  for (const field of sorted(Object.keys(beforeProperties))) {
    const next = `${where}.properties[${JSON.stringify(field)}]`;
    if (!(field in afterProperties)) {
      findings.push({ kind: 'property-removed', ...context, pointer: where, field });
    } else {
      compareSchema(beforeProperties[field], afterProperties[field], next, findings, context);
    }
  }
  if (before.items || after.items) {
    if (!before.items || !after.items) {
      findings.push({ kind: 'items-removed', ...context, pointer: where });
    } else {
      compareSchema(before.items, after.items, `${where}.items`, findings, context);
    }
  }
}

function compareParameters(before, after, where, findings, context) {
  const beforeMap = new Map((before.parameters || []).map((p) => [`${p.in}:${p.name}`, p]));
  const afterMap = new Map((after.parameters || []).map((p) => [`${p.in}:${p.name}`, p]));
  for (const [key, parameter] of beforeMap) {
    if (!afterMap.has(key)) {
      findings.push({ kind: 'parameter-removed', ...context, pointer: where, parameter: parameter.name, in: parameter.in });
    } else {
      const next = afterMap.get(key);
      if (!parameter.required && next.required) {
        findings.push({ kind: 'parameter-required-added', ...context, pointer: where, parameter: parameter.name, in: parameter.in });
      }
      compareSchema(parameter.schema, next.schema, `${where}.parameters[${parameter.in}:${parameter.name}].schema`, findings, context);
    }
  }
  for (const [key, parameter] of afterMap) {
    if (!beforeMap.has(key) && parameter.required) {
      findings.push({ kind: 'parameter-required-added', ...context, pointer: where, parameter: parameter.name, in: parameter.in });
    }
  }
}

function compareOperation(pathValue, method, before, after, findings) {
  const where = `paths[${JSON.stringify(pathValue)}].${method}`;
  const context = { path: pathValue, method };
  // A route losing (or loosening) its credential is at least as breaking as a
  // removed field, so security is part of the contract, not just metadata.
  if (JSON.stringify(before.security) !== JSON.stringify(after.security)) {
    findings.push({
      kind: 'security-changed',
      ...context,
      pointer: where,
      before: before.security,
      after: after.security,
    });
  }
  compareParameters(before, after, where, findings, context);
  if (!before.requestBody && after.requestBody && after.requestBody.required) {
    findings.push({ kind: 'request-body-required-added', path: pathValue, method, pointer: where });
  } else if (before.requestBody && !after.requestBody) {
    findings.push({ kind: 'request-body-removed', path: pathValue, method, pointer: where });
  } else if (before.requestBody && after.requestBody) {
    if (!before.requestBody.required && after.requestBody.required) {
      findings.push({ kind: 'request-body-required-added', path: pathValue, method, pointer: where });
    }
    const beforeContent = before.requestBody.content || {};
    const afterContent = after.requestBody.content || {};
    for (const media of sorted(Object.keys(beforeContent))) {
      if (!afterContent[media]) {
        findings.push({ kind: 'request-content-removed', path: pathValue, method, pointer: `${where}.requestBody`, media });
      } else {
        compareSchema(beforeContent[media].schema, afterContent[media].schema, `${where}.requestBody.content[${JSON.stringify(media)}].schema`, findings, context);
      }
    }
  }
  const beforeResponses = before.responses || {};
  const afterResponses = after.responses || {};
  for (const code of sorted(Object.keys(beforeResponses))) {
    if (!(code in afterResponses)) {
      findings.push({ kind: 'response-removed', path: pathValue, method, code });
      continue;
    }
    const beforeContent = beforeResponses[code].content || {};
    const afterContent = afterResponses[code].content || {};
    for (const media of sorted(Object.keys(beforeContent))) {
      if (!afterContent[media]) {
        findings.push({ kind: 'response-content-removed', path: pathValue, method, code, media });
      } else {
        compareSchema(
          beforeContent[media].schema,
          afterContent[media].schema,
          `${where}.responses[${code}].content[${JSON.stringify(media)}].schema`,
          findings,
          context
        );
      }
    }
  }
}

function diffContracts(before, after) {
  const findings = [];
  for (const pathValue of sorted(Object.keys(before.paths || {}))) {
    if (!after.paths?.[pathValue]) {
      findings.push({ kind: 'path-removed', path: pathValue });
      continue;
    }
    for (const method of sorted(Object.keys(before.paths[pathValue]))) {
      if (!after.paths[pathValue][method]) {
        findings.push({ kind: 'method-removed', path: pathValue, method });
      } else {
        compareOperation(pathValue, method, before.paths[pathValue][method], after.paths[pathValue][method], findings);
      }
    }
  }
  return findings;
}

function coverageFor(contract, routes) {
  const documentedOperations = [];
  for (const pathValue of sorted(Object.keys(contract.paths))) {
    for (const method of sorted(Object.keys(contract.paths[pathValue]))) {
      documentedOperations.push(operationKey(pathValue, method));
    }
  }
  const v1Routes = [];
  const appRoutes = [];
  for (const route of routes) {
    const key = operationKey(route.path, route.method);
    if (route.path.startsWith('/api/v1/')) {
      v1Routes.push(operationKey(route.path.slice('/api/v1'.length), route.method));
    } else {
      appRoutes.push(key);
    }
  }
  const documented = new Set(documentedOperations);
  const mounted = new Set(v1Routes);
  const documentedNotMounted = documentedOperations.filter((operation) => !mounted.has(operation));
  const mountedNotDocumented = v1Routes.filter((operation) => !documented.has(operation));
  return {
    formatVersion: 1,
    documentedOperations,
    v1Routes,
    appRoutes,
    documentedNotMounted,
    mountedNotDocumented,
    counts: {
      documented: documentedOperations.length,
      v1Routes: v1Routes.length,
      appRoutes: appRoutes.length,
      documentedNotMounted: documentedNotMounted.length,
      mountedNotDocumented: mountedNotDocumented.length,
    },
  };
}

function loadProbe() {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(HERE, 'probe.ts')],
    { cwd: BACKEND, encoding: 'utf8', env: process.env, maxBuffer: 20 * 1024 * 1024 }
  );
  if (result.error) fail(`probe could not run: ${result.error.message}`);
  if (result.status !== 0) fail(`probe failed:\n${result.stderr || result.stdout}`);
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    fail(`probe did not return JSON: ${error.message}\n${result.stdout.slice(0, 2000)}`);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`cannot read ${path.relative(BACKEND, file)}: ${error.message}`);
  }
}

function loadAllowlist() {
  if (!fs.existsSync(ALLOWLIST_FILE)) return [];
  const entries = readJson(ALLOWLIST_FILE);
  if (!Array.isArray(entries)) fail('docs/openapi-allowlist.json must be an array');
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== 'object') fail(`allowlist entry ${index} is not an object`);
    if (!entry.kind || !entry.path) fail(`allowlist entry ${index} needs kind and path`);
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 10) {
      fail(`allowlist entry ${index} needs a reason of at least 10 characters`);
    }
    if (typeof entry.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires)) {
      fail(`allowlist entry ${index} needs a YYYY-MM-DD date in expires`);
    }
    const expiry = new Date(`${entry.expires}T23:59:59.999Z`);
    if (
      Number.isNaN(expiry.getTime()) ||
      expiry.toISOString().slice(0, 10) !== entry.expires
    ) {
      fail(`allowlist entry ${index} has an invalid calendar date in expires`);
    }
    if (expiry < today) fail(`allowlist entry ${index} expired on ${entry.expires}`);
  }
  return entries;
}

function findingMatches(entry, finding) {
  if (entry.kind !== finding.kind || entry.path !== finding.path) return false;
  for (const key of ['method', 'code', 'pointer', 'field', 'media', 'parameter', 'in']) {
    if (entry[key] !== undefined && entry[key] !== finding[key]) return false;
  }
  return true;
}

function applyAllowlist(findings, allowlist) {
  const unresolved = [];
  const used = new Set();
  for (const finding of findings) {
    const index = allowlist.findIndex((entry) => findingMatches(entry, finding));
    if (index === -1) unresolved.push(finding);
    else used.add(index);
  }
  return { unresolved, used };
}

function applyBreakingFixture(fixture) {
  return {
    paths: {
      '/fixture': {
        post: {
          parameters: [
            { name: 'keep', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'removedParam', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'requiredParam', in: 'query', required: false, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: fixture.required || ['email', 'age'],
                  additionalProperties: false,
                  properties: {
                    email: { type: 'string' },
                    age: { type: 'number' },
                    user: { type: 'string' },
                    nickname: { type: 'string', format: 'email' },
                    newRequired: { type: 'string', nullable: true },
                    status: { type: 'string', enum: ['open', 'closed'] },
                    choice: { oneOf: [{ type: 'string' }, { type: 'number' }] },
                  },
                },
              },
              'text/plain': { schema: { type: 'string' } },
            },
          },
          security: [{ bearerAuth: [] }],
          responses: {
            201: { content: { 'application/json': { schema: { type: 'object' } } } },
            409: { content: { 'text/plain': { schema: { type: 'string' } } } },
          },
        },
      },
      '/fixture/items': {
        get: {
          responses: {
            200: { content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } } },
          },
        },
      },
      '/fixture/removed': {
        get: {
          responses: { 200: { content: { 'application/json': { schema: { type: 'object' } } } } },
        },
      },
      '/fixture/method': {
        get: { responses: { 200: { content: { 'application/json': { schema: { type: 'object' } } } } } },
        post: { responses: { 201: { content: { 'application/json': { schema: { type: 'object' } } } } } },
      },
      '/fixture/body': {
        post: { requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } } },
      },
      '/fixture/required': {
        post: { requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } } },
      },
      '/fixture/response': {
        get: { responses: { 200: { content: { 'application/json': { schema: { type: 'object' } } } } } },
      },
    },
  };
}

function runBreakingFixture() {
  const fixture = readJson(BREAKING_FIXTURE);
  const before = applyBreakingFixture(fixture);
  const after = JSON.parse(JSON.stringify(before));
  delete after.paths['/fixture/removed'];
  delete after.paths['/fixture/method'].get;
  delete after.paths['/fixture/body'].post.requestBody;
  delete after.paths['/fixture/response'].get.responses[200].content;
  delete after.paths['/fixture/items'].get.responses[200].content['application/json'].schema.items;
  after.paths['/fixture'].post.parameters.splice(1, 1);
  after.paths['/fixture'].post.parameters.find((parameter) => parameter.name === 'requiredParam').required = true;
  after.paths['/fixture'].post.parameters.push({
    name: 'newParam',
    in: 'query',
    required: true,
    schema: { type: 'string' },
  });
  after.paths['/fixture/required'].post.requestBody.required = true;
  delete after.paths['/fixture'].post.requestBody.content['text/plain'];
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.required = ['newRequired'];
  delete after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.email;
  delete after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.age;
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.user = { type: 'string' };
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.user.type = 'number';
  delete after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.nickname.type;
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.nickname.format = 'uuid';
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.newRequired.nullable = false;
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.status.enum = ['open'];
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.properties.choice.oneOf.pop();
  after.paths['/fixture'].post.requestBody.content['application/json'].schema.additionalProperties = true;
  delete after.paths['/fixture'].post.security;
  delete after.paths['/fixture'].post.responses[201];
  delete after.paths['/fixture'].post.responses[409].content['text/plain'];
  const findings = diffContracts(normalizeContract(before), normalizeContract(after));
  const kinds = new Set(findings.map((finding) => finding.kind));
  const expectedKinds = [
    'path-removed',
    'method-removed',
    'required-removed',
    'required-added',
    'property-removed',
    'type-changed',
    'format-changed',
    'nullable-changed',
    'additional-properties-changed',
    'enum-value-removed',
    'composition-changed',
    'items-removed',
    'parameter-removed',
    'parameter-required-added',
    'request-body-required-added',
    'request-body-removed',
    'request-content-removed',
    'response-removed',
    'response-content-removed',
    'security-changed',
  ];
  for (const required of expectedKinds) {
    if (!kinds.has(required)) fail(`breaking fixture did not detect ${required}`);
  }
  if (!findings.some((finding) => finding.kind === 'type-changed' && finding.after === undefined)) {
    fail('breaking fixture did not detect removal of a schema type');
  }
  const { unresolved } = applyAllowlist(findings, []);
  if (unresolved.length === 0) fail('breaking fixture was not rejected without an allowlist');
  const schemaFindings = findings.filter(
    (finding) => finding.kind === 'required-removed' || finding.kind === 'type-changed'
  );
  if (schemaFindings.length === 0) fail('breaking fixture produced no schema findings');
  if (schemaFindings.some((finding) => !finding.path || !finding.method)) {
    fail('schema findings must carry path and method');
  }
  const requiredFinding = schemaFindings.find((finding) => finding.kind === 'required-removed');
  const typeFinding = schemaFindings.find((finding) => finding.kind === 'type-changed' && finding.after === undefined);
  if (!requiredFinding || !typeFinding) fail('fixture did not produce the schema findings under test');
  const schemaAllowlist = [
    {
      kind: 'required-removed',
      path: '/fixture',
      method: 'post',
      field: requiredFinding.field,
      reason: 'literal allowlist regression fixture, never a real approval',
      expires: '2099-01-01',
    },
    {
      kind: 'type-changed',
      path: '/fixture',
      method: 'post',
      pointer: typeFinding.pointer,
      reason: 'literal allowlist regression fixture, never a real approval',
      expires: '2099-01-01',
    },
  ];
  const schemaResult = applyAllowlist([requiredFinding, typeFinding], schemaAllowlist);
  if (schemaResult.unresolved.length > 0 || schemaResult.used.size !== 2) {
    fail(`schema findings were not allowlistable: ${JSON.stringify(schemaResult)}`);
  }
  console.log(
    `BREAKING_FIXTURE=REJECTED findings=${findings.length} kinds=${sorted(kinds).join(',')}`
  );
  console.log(`ALLOWLIST_FIXTURE=MATCH schema-findings=${schemaFindings.length} allowed=2`);
}

const MOUNTED_NOT_DOCUMENTED = 'mounted v1 operations are not documented:';
const DOCUMENTED_NOT_MOUNTED = 'documented operations are not mounted:';

function coverageInventoryProblems(coverage) {
  const problems = [];
  if (coverage.mountedNotDocumented.length > 0) {
    problems.push(`${MOUNTED_NOT_DOCUMENTED} ${coverage.mountedNotDocumented.join(', ')}`);
  }
  if (coverage.documentedNotMounted.length > 0) {
    problems.push(`${DOCUMENTED_NOT_MOUNTED} ${coverage.documentedNotMounted.join(', ')}`);
  }
  return problems;
}

function storedCoverageProblems(coverage) {
  const problems = [];
  if (coverage.documentedOperations.length !== coverage.counts.documented) {
    problems.push('documentedOperations does not match counts.documented');
  }
  if (coverage.v1Routes.length !== coverage.counts.v1Routes) {
    problems.push('v1Routes does not match counts.v1Routes');
  }
  if (coverage.mountedNotDocumented.length !== coverage.counts.mountedNotDocumented) {
    problems.push('mountedNotDocumented does not match counts.mountedNotDocumented');
  }
  if (coverage.documentedNotMounted.length !== coverage.counts.documentedNotMounted) {
    problems.push('documentedNotMounted does not match counts.documentedNotMounted');
  }
  return problems;
}

function assertStoredCoverage(coverage) {
  const problems = storedCoverageProblems(coverage);
  if (problems.length > 0) throw new Error(`stored coverage snapshot is stale: ${problems.join('; ')}`);
  const inventory = coverageInventoryProblems(coverage);
  if (inventory.length > 0) throw new Error(`stored coverage snapshot has route gaps: ${inventory.join('; ')}`);
}

function assertCoverageInventory(coverage) {
  const problems = coverageInventoryProblems(coverage);
  if (problems.length > 0) throw new Error(problems.join('; '));
}

function coverageSnapshotOffset(expectedText, actualText) {
  if (expectedText === actualText) return -1;
  let offset = 0;
  while (offset < actualText.length && actualText[offset] === expectedText[offset]) offset += 1;
  return offset;
}

function assertCoverageSnapshotCurrent(expectedText, actualText) {
  const offset = coverageSnapshotOffset(expectedText, actualText);
  if (offset >= 0) {
    throw new Error(
      `stale stored coverage snapshot at byte ${offset}; run npm run contract:update and review the route gap`
    );
  }
}

// The gate wiring both entry points use. Keeping the inventory check inside
// this wrapper is what makes deleting it visible to the fixture: main and the
// fixture call the same sequence, not two separate assertions.
function assertContractCurrent(coverage, expectedText, actualText) {
  assertCoverageInventory(coverage);
  assertCoverageSnapshotCurrent(expectedText, actualText);
}

// The ratchet's own negative control. It calls the same assertions as the real
// gate and proves that each one throws, so a deleted or weakened gate fails
// here instead of staying green. This does not add a route to the application.
function runCoverageFixture() {
  const contract = normalizeContract({ paths: { '/documented': { get: {} } } });
  const valid = coverageFor(contract, [{ path: '/api/v1/documented', method: 'get' }]);
  const expectedText = `${JSON.stringify(valid, null, 2)}\n`;
  assert.doesNotThrow(() => assertContractCurrent(valid, expectedText, expectedText));

  const undocumentedRoute = coverageFor(contract, [
    { path: '/api/v1/documented', method: 'get' },
    { path: '/api/v1/undocumented', method: 'post' },
  ]);
  assert.throws(
    () => assertContractCurrent(undocumentedRoute, expectedText, expectedText),
    (error) => error.message === `${MOUNTED_NOT_DOCUMENTED} POST /undocumented`
  );

  const unmountedDocument = coverageFor(
    normalizeContract({
      paths: { '/documented': { get: {} }, '/documented-only': { get: {} } },
    }),
    [{ path: '/api/v1/documented', method: 'get' }]
  );
  assert.throws(
    () => assertContractCurrent(unmountedDocument, expectedText, expectedText),
    (error) => error.message === `${DOCUMENTED_NOT_MOUNTED} GET /documented-only`
  );

  const stale = { ...valid, counts: { ...valid.counts, v1Routes: 2 } };
  assert.throws(
    () => assertContractCurrent(valid, expectedText, `${JSON.stringify(stale, null, 2)}\n`),
    /stale stored coverage snapshot at byte \d+/
  );

  const stored = readJson(COVERAGE_FILE);
  assertStoredCoverage(stored);
  console.log('COVERAGE_FIXTURE=REJECTED mountedNotDocumented=1 documentedNotMounted=1 staleSnapshot=1');
  console.log(
    `CONTRACT_COVERAGE_SNAPSHOT documented=${stored.counts.documented} v1Routes=${stored.counts.v1Routes} ` +
      `mountedNotDocumented=${stored.counts.mountedNotDocumented} documentedNotMounted=${stored.counts.documentedNotMounted}`
  );
}

function main() {
  if (args.has('--fixture-breaking')) {
    runBreakingFixture();
    runCoverageFixture();
    return;
  }

  const probe = loadProbe();
  const current = normalizeContract(probe.swagger);
  const coverage = coverageFor(current, probe.routes);

  if (args.has('--check')) {
    // The synthetic fixtures are part of the gate, not a separate optional
    // command: a diff or coverage regression must fail contract:check even
    // when the real snapshot happens to be unchanged.
    runBreakingFixture();
    runCoverageFixture();
    if (!fs.existsSync(SNAPSHOT_FILE)) fail('docs/openapi.snapshot.json is missing; run npm run contract:update');
    if (!fs.existsSync(COVERAGE_FILE)) fail('docs/openapi-coverage.json is missing; run npm run contract:update');
    const stored = readJson(SNAPSHOT_FILE);
    if (!stored.paths) fail('docs/openapi.snapshot.json has no paths');
    const allowlist = loadAllowlist();
    const findings = diffContracts(stored, current);
    const { unresolved, used } = applyAllowlist(findings, allowlist);
    // Ratchet: adding a mounted v1 route without documenting it must fail the
    // contract check. `contract:update` still writes the honest inventory so a
    // partially documented surface can be reviewed instead of hidden. The
    // wrapper runs this before the stale-byte comparison so the actionable
    // route error wins.
    const expectedCoverage = `${JSON.stringify(coverage, null, 2)}\n`;
    assertContractCurrent(coverage, expectedCoverage, fs.readFileSync(COVERAGE_FILE, 'utf8'));
    if (unresolved.length > 0) {
      for (const finding of unresolved) {
        console.error(`CONTRACT_BREAKING ${JSON.stringify(finding)}`);
      }
      fail(`${unresolved.length} breaking change(s) lack a reasoned, unexpired allowlist entry`);
    }
    console.log(
      `CONTRACT_SNAPSHOT=MATCH paths=${Object.keys(current.paths).length} findings=${findings.length} allowed=${used.size}`
    );
    console.log(
      `CONTRACT_COVERAGE documented=${coverage.counts.documented} v1Routes=${coverage.counts.v1Routes} ` +
        `mountedNotDocumented=${coverage.counts.mountedNotDocumented} documentedNotMounted=${coverage.counts.documentedNotMounted}`
    );
    return;
  }

  fs.writeFileSync(SNAPSHOT_FILE, `${JSON.stringify(current, null, 2)}\n`);
  fs.writeFileSync(COVERAGE_FILE, `${JSON.stringify(coverage, null, 2)}\n`);
  console.log(
    `CONTRACT_SNAPSHOT=UPDATED paths=${Object.keys(current.paths).length} documentedNotMounted=${coverage.counts.documentedNotMounted} ` +
      `mountedNotDocumented=${coverage.counts.mountedNotDocumented}`
  );
}

try {
  main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
