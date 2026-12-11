/**
 * OpenAPI 3 contract for every mounted `/api/v1` operation.
 *
 * The document is hand-maintained, but it is deliberately assembled from
 * shared request schemas and shared error responses so a new operation cannot
 * quietly copy a shape that has already drifted. `scripts/contract/snapshot.mjs`
 * enforces two invariants on every check:
 *
 *   1. every mounted v1 route appears here, and
 *   2. every documented operation is still mounted.
 *
 * Security schemes describe the transport credential; the moderation router
 * additionally enforces its IP allowlist outside OpenAPI (documented on each
 * moderation operation) because a network restriction is not expressible in
 * the OpenAPI security model.
 */

export type AuthKind = 'public' | 'member' | 'optional-member' | 'moderator' | 'capability' | 'webhook';
export type ErrorCode = 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503;

export interface OperationConfig {
  auth?: AuthKind;
  description?: string;
  params?: Record<string, unknown>[];
  // A named JSON schema uses the default media type; a raw body must declare
  // every media type it accepts (forms, for example).
  body?: string | { schema: string; media: string[] };
  bodyRequired?: boolean;
  responses: Record<number, Record<string, unknown>>;
  errors?: ErrorCode[];
}

export const AUTH: Record<AuthKind, Record<string, unknown>[] | undefined> = {
  public: undefined,
  member: [{ bearerAuth: [] }],
  // An anonymous caller and a signed-in member see different private fields
  // and blocked-pair filtering, so both are valid credentials.
  'optional-member': [{}, { bearerAuth: [] }],
  moderator: [{ moderatorBearer: [] }],
  capability: [{ capabilityToken: [] }],
  webhook: [{ webhookSecret: [] }],
};

export const ERROR_RESPONSES: Record<ErrorCode, string> = {
  400: 'BadRequest',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'NotFound',
  409: 'Conflict',
  410: 'Gone',
  429: 'TooManyRequests',
  503: 'ServiceUnavailable',
};

/** A successful JSON payload whose detailed DTO is described on the operation. */
export const json = (description: string) => ({
  description,
  content: {
    'application/json': { schema: { $ref: '#/components/schemas/JsonObject' } },
  },
});

/** A page that also answers JSON when the caller sends `Accept: application/json`. */
export const htmlOrJson = (description: string) => ({
  description,
  content: {
    'text/html': { schema: { type: 'string' } },
    'application/json': { schema: { $ref: '#/components/schemas/JsonObject' } },
  },
});

export const text = (description: string, mediaType: string) => ({
  description,
  content: { [mediaType]: { schema: { type: 'string' } } },
});

export function operation(
  tag: string,
  summary: string,
  config: OperationConfig
): Record<string, unknown> {
  const security = AUTH[config.auth ?? 'public'];
  const responses: Record<string, unknown> = {};
  for (const code of config.errors ?? []) {
    responses[String(code)] = { $ref: `#/components/responses/${ERROR_RESPONSES[code]}` };
  }
  for (const [code, response] of Object.entries(config.responses)) {
    responses[code] = response;
  }
  const body =
    typeof config.body === 'string'
      ? { schema: config.body, media: ['application/json'] }
      : config.body;
  return {
    tags: [tag],
    summary,
    ...(config.description ? { description: config.description } : {}),
    ...(security ? { security } : {}),
    ...(config.params?.length ? { parameters: config.params } : {}),
    ...(body
      ? {
          requestBody: {
            required: config.bodyRequired !== false,
            content: Object.fromEntries(
              body.media.map((mediaType) => [
                mediaType,
                { schema: { $ref: `#/components/schemas/${body.schema}` } },
              ])
            ),
          },
        }
      : {}),
    responses,
  };
}

export const path = (name = 'id'): Record<string, unknown> => ({
  name,
  in: 'path',
  required: true,
  schema: { type: 'string' },
});

export const decision = (...values: string[]): Record<string, unknown> => ({
  name: 'decision',
  in: 'path',
  required: true,
  schema: { type: 'string', enum: values },
});

export const query = (
  name: string,
  schema: Record<string, unknown>,
  description?: string
): Record<string, unknown> => ({
  name,
  in: 'query',
  required: false,
  schema,
  ...(description ? { description } : {}),
});

export const stringQuery = (name: string, description?: string) =>
  query(name, { type: 'string' }, description);
export const enumQuery = (name: string, values: string[], description?: string) =>
  query(name, { type: 'string', enum: values }, description);
export const intQuery = (name: string, bounds: { min?: number; max?: number; default?: number } = {}) =>
  query(name, { type: 'integer', ...bounds });

export const idParam = path('id');
export const userIdParam = path('userId');
export const listCursor = stringQuery('cursor', 'Opaque keyset cursor from the previous page.');
export const listLimit = intQuery('limit', { min: 1, max: 100 });

export const moderationNetworkNote =
  'This route is also restricted by MODERATION_IP_ALLOWLIST at the TCP/proxy boundary (a 403 is returned outside it); the IP restriction is not expressible as an OpenAPI security scheme.';

