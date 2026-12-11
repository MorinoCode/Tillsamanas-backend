/**
 * The one site-boundary and deployment-safety implementation.
 *
 * This file is deliberately plain ESM with no dependencies: the production
 * boot guard (TypeScript), the release gate (Node before `npm install` in the
 * compose image), and the runtime capability endpoint all call these functions.
 * A policy object is always passed in explicitly so the gate can prove an
 * override policy and the server can use the bundled policy without either
 * side implementing a second version of the SameSite decision.
 */

export function parsedOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * An exact browser origin: no path, query, fragment, credentials or trailing
 * slash. Express CORS compares the Origin header byte-for-byte, so accepting a
 * normalized-but-different value in the gate would be a false pass.
 */
export function canonicalOrigin(value) {
  const url = parsedOrigin(value);
  return url && url.origin === value ? url.origin : null;
}

function labelsOf(host) {
  return host.split('.').filter(Boolean);
}

function siteCandidates(policy) {
  const sites = Array.isArray(policy?.sites) ? policy.sites : [];
  const suffixes = Array.isArray(policy?.multiLabelPublicSuffixes)
    ? policy.multiLabelPublicSuffixes
    : [];
  return {
    sites: sites.map((value) => String(value).toLowerCase()).filter(Boolean),
    suffixes: suffixes.map((value) => String(value).toLowerCase()).filter(Boolean),
  };
}

/**
 * The registrable site of an origin, used for the SameSite boundary.
 *
 * A site is proven only by an explicit policy entry:
 *  - `sites` names a registrable domain shared by its subdomains
 *    (`example.com` makes `www.example.com` and `api.example.com` same-site);
 *  - `multiLabelPublicSuffixes` names a boundary where every direct child is
 *    its own site (`github.io` makes `a.github.io` and `b.github.io` different).
 *
 * There is deliberately no "last two labels" fallback. An unlisted multi-label
 * suffix cannot be distinguished from a private hosting suffix, so returning
 * `null` makes cookie mode fail closed instead of silently shipping a
 * SameSite=Strict cookie the browser will never send.
 */
export function siteKey(origin, policy) {
  const url = parsedOrigin(origin);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return host;
  // IPv4 and bracketed IPv6 literals have no registrable suffix.
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return host;

  const labels = labelsOf(host);
  const { sites, suffixes } = siteCandidates(policy);

  // An explicit site entry may be the host itself or a parent domain. Choose
  // the longest match so a more specific entry wins over a broader one.
  let bestSite = null;
  for (const site of sites) {
    if (host === site || host.endsWith(`.${site}`)) {
      if (!bestSite || site.length > bestSite.length) bestSite = site;
    }
  }
  if (bestSite) return bestSite;

  // A public/private suffix needs at least one label before it. Choose the
  // longest suffix for `shop.example.co.uk` -> `example.co.uk`.
  let bestSuffix = null;
  for (const suffix of suffixes) {
    if (host.endsWith(`.${suffix}`)) {
      if (!bestSuffix || suffix.length > bestSuffix.length) bestSuffix = suffix;
    }
  }
  if (bestSuffix) {
    // `endsWith('.<suffix>')` guarantees at least one label before the suffix.
    const suffixLabels = labelsOf(bestSuffix);
    return labels.slice(-(suffixLabels.length + 1)).join('.');
  }

  return null;
}

export function originsAreSameSite(a, b, policy) {
  const left = siteKey(a, policy);
  const right = siteKey(b, policy);
  return left !== null && left === right;
}

function candidateBoundary(origin) {
  const url = parsedOrigin(origin);
  if (!url) return null;
  const labels = labelsOf(url.hostname.toLowerCase());
  if (labels.length < 2) return null;
  // Do not guess a broad last-two-label suffix from a multi-label host: for
  // `a.foo.example.dev` that guess would be `example.dev`, which turns several
  // private subdomains into one site. Name the narrow parent boundary instead;
  // the operator must replace it with the exact policy value if it differs.
  return labels.length > 2 ? labels.slice(1).join('.') : labels.join('.');
}

/**
 * Actionable wording: name the narrow candidate boundary and say which list is
 * the safe choice. For a shared/private hosting suffix (`repl.co`, `github.io`),
 * adding it to `sites` would make every customer subdomain same-site, so the
 * suffix list is the correct entry; `sites` is only for a normal registrable
 * domain the operator controls.
 */
export function siteProofProblem(origin, policy) {
  const boundary = candidateBoundary(origin);
  const entry = boundary ? JSON.stringify(boundary) : 'the exact registrable domain';
  return (
    `Cannot prove a site boundary for ${origin}: add ${entry} to ` +
    '"multiLabelPublicSuffixes" in backend/src/config/authDeploymentPolicy.json only if ' +
    'it is the exact shared/private suffix, or to "sites" only if it is the exact ' +
    'registrable domain you control; do not broaden a multi-label private suffix to a ' +
    'two-label guess. Alternatively use a same-site web/API origin pair.'
  );
}

export function refreshCookiePolicyProblems(cookie) {
  const problems = [];
  if (typeof cookie?.name !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(cookie.name)) {
    problems.push('The shared refresh-cookie policy needs a valid cookie-token name.');
  }
  if (
    typeof cookie?.path !== 'string' ||
    !cookie.path.startsWith('/') ||
    /[\u0000-\u001f\u007f;]/.test(cookie.path)
  ) {
    problems.push(
      'The shared refresh-cookie policy needs an absolute Path without control characters or semicolons.'
    );
  }
  if (cookie?.sameSite !== 'strict') {
    problems.push('The shared refresh-cookie policy must use SameSite=Strict.');
  }
  if (cookie?.secure !== true) {
    problems.push('The shared refresh-cookie policy must set Secure.');
  }
  if (cookie?.httpOnly !== true) {
    problems.push('The shared refresh-cookie policy must set HttpOnly.');
  }
  return problems;
}

/**
 * Returns actionable problems instead of throwing so both the boot guard and
 * the offline release gate report every mismatch in one run. Empty means the
 * effective configuration is safe for the selected transport.
 */
export function authDeploymentProblems(input, policy) {
  const problems = [];
  const web = parsedOrigin(input.webOrigin);
  const api = parsedOrigin(input.apiOrigin);
  const cookiePolicy = input.cookiePolicy ?? policy?.refreshCookie;

  if (!web) {
    problems.push(`PUBLIC_WEB_URL is not an absolute http(s) origin: ${JSON.stringify(input.webOrigin)}`);
  }
  if (!api) {
    problems.push(`PUBLIC_API_URL is not an absolute http(s) origin: ${JSON.stringify(input.apiOrigin)}`);
  }

  if (input.corsOrigins.length === 0) {
    problems.push('CORS_ORIGIN must list the browser origin(s); an empty list rejects every credentialed request.');
  }
  for (const origin of input.corsOrigins) {
    if (origin === '*') {
      problems.push('CORS_ORIGIN cannot be "*": browsers reject credentials with a wildcard origin.');
    } else if (!canonicalOrigin(origin)) {
      problems.push(
        `CORS_ORIGIN must contain exact http(s) origins without a path, query or trailing slash: ${JSON.stringify(origin)}`
      );
    } else if (input.production && parsedOrigin(origin)?.protocol !== 'https:') {
      problems.push(`CORS_ORIGIN must contain only https origins in production: ${JSON.stringify(origin)}`);
    }
  }

  // These apply to both transports: the browser still needs CORS to read the
  // API, and production links must not be http. Only the SameSite boundary and
  // the hardened cookie shape are cookie-specific.
  if (input.production && input.corsExplicit === false) {
    problems.push('CORS_ORIGIN must list the allowed web origin(s) in production.');
  }
  if (web && !input.corsOrigins.includes(web.origin)) {
    problems.push(
      `CORS_ORIGIN must include the web origin (${web.origin}); otherwise the browser cannot read the API response.`
    );
  }
  if (input.production && web && web.protocol !== 'https:') {
    problems.push('PUBLIC_WEB_URL must be https in production.');
  }
  if (input.production && api && api.protocol !== 'https:') {
    problems.push('PUBLIC_API_URL must be https in production.');
  }
  // The public web URL is an origin in both transports; a path or trailing
  // slash is an inexact deployment value even when the refresh token is in the
  // body. The API URL legitimately carries its `/api/v1` path, but it must not
  // end in a second path separator.
  if (web && canonicalOrigin(input.webOrigin) === null) {
    problems.push(
      `PUBLIC_WEB_URL must be an exact origin (no path or trailing slash): ${JSON.stringify(input.webOrigin)}`
    );
  }
  if (input.apiOrigin.endsWith('/')) {
    problems.push(`PUBLIC_API_URL must not end with a trailing slash: ${JSON.stringify(input.apiOrigin)}`);
  }

  // The shared policy is a deployment invariant in every transport. A body
  // deployment does not issue the cookie, but a weakened file must not sit in
  // an image waiting for a flag flip.
  problems.push(...refreshCookiePolicyProblems(cookiePolicy));

  if (!input.cookieMode) return uniqueProblems(problems);

  const webSite = web ? siteKey(input.webOrigin, policy) : null;
  const apiSite = api ? siteKey(input.apiOrigin, policy) : null;
  if (web && webSite === null) problems.push(siteProofProblem(input.webOrigin, policy));
  if (api && apiSite === null) problems.push(siteProofProblem(input.apiOrigin, policy));
  if (webSite !== null && apiSite !== null && webSite !== apiSite) {
    problems.push(
      `SameSite=Strict cookie mode needs a same-site web/API pair, but ${input.webOrigin} is ${webSite} and ${input.apiOrigin} is ${apiSite}. Put the API behind a same-site path/BFF proxy, or set AUTH_REFRESH_COOKIE=0 here.`
    );
  }

  if (api) {
    for (const origin of input.corsOrigins) {
      if (origin === '*' || !parsedOrigin(origin)) continue;
      const originSite = siteKey(origin, policy);
      if (originSite === null) {
        problems.push(siteProofProblem(origin, policy));
      } else if (apiSite !== null && originSite !== apiSite) {
        problems.push(
          `CORS_ORIGIN lists a cross-site origin (${origin}) while cookie mode is on; SameSite=Strict would drop the refresh cookie for it. Remove it or use a same-site BFF.`
        );
      }
    }
  }

  return uniqueProblems(problems);
}

function uniqueProblems(problems) {
  return [...new Set(problems)];
}
