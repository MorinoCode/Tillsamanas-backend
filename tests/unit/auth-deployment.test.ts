import { describe, expect, it } from 'vitest';
import {
  authDeploymentProblems,
  canonicalOrigin,
  originsAreSameSite,
  REFRESH_COOKIE_POLICY,
  refreshCookiePolicyProblems,
  siteKey,
} from '../../src/services/authDeployment';
import {
  siteKey as sharedSiteKey,
  siteProofProblem,
} from '../../src/services/authDeploymentBoundary.mjs';

const base = {
  cookieMode: true,
  production: false,
  webOrigin: 'https://www.example.test',
  apiOrigin: 'https://api.example.test/api/v1',
  corsOrigins: ['https://www.example.test'],
};

describe('auth deployment policy', () => {
  it('publishes the hardened cookie attributes from the shared policy file', () => {
    expect(REFRESH_COOKIE_POLICY).toMatchObject({
      name: 'tills_refresh',
      path: '/api/v1/auth',
      sameSite: 'strict',
      sameSiteDisplay: 'Strict',
      secure: true,
      httpOnly: true,
    });
    expect(refreshCookiePolicyProblems()).toEqual([]);
  });

  it('refuses a weakened shared cookie policy', () => {
    expect(refreshCookiePolicyProblems({})).toEqual([
      'The shared refresh-cookie policy needs a valid cookie-token name.',
      'The shared refresh-cookie policy needs an absolute Path without control characters or semicolons.',
      'The shared refresh-cookie policy must use SameSite=Strict.',
      'The shared refresh-cookie policy must set Secure.',
      'The shared refresh-cookie policy must set HttpOnly.',
    ]);
    expect(
      refreshCookiePolicyProblems({
        name: 'bad name',
        path: '/api/v1/auth;bad',
        sameSite: 'strict',
        secure: true,
        httpOnly: true,
      })
    ).toEqual([
      'The shared refresh-cookie policy needs a valid cookie-token name.',
      'The shared refresh-cookie policy needs an absolute Path without control characters or semicolons.',
    ]);
    expect(
      authDeploymentProblems({
        ...base,
        cookiePolicy: { name: 'x', path: '/', sameSite: 'lax', secure: false, httpOnly: false },
      }).join(' ')
    ).toMatch(/SameSite=Strict.*Secure.*HttpOnly/);
  });

  it('accepts only exact browser origins for CORS and the public web origin', () => {
    expect(canonicalOrigin('https://www.example.test')).toBe('https://www.example.test');
    expect(canonicalOrigin('https://www.example.test/')).toBeNull();
    expect(canonicalOrigin('https://www.example.test/app')).toBeNull();
    expect(canonicalOrigin('https://www.example.test?x=1')).toBeNull();
    expect(canonicalOrigin('not a url')).toBeNull();

    const trailing = authDeploymentProblems({ ...base, corsOrigins: ['https://www.example.test/'] });
    expect(trailing.join(' ')).toMatch(/without a path, query or trailing slash/);
    expect(trailing.join(' ')).toMatch(/must include the web origin/);

    const pathWeb = authDeploymentProblems({ ...base, webOrigin: 'https://www.example.test/app' });
    expect(pathWeb.join(' ')).toMatch(/PUBLIC_WEB_URL must be an exact origin/);
    const slashWeb = authDeploymentProblems({ ...base, webOrigin: 'https://www.example.test/' });
    expect(slashWeb.join(' ')).toMatch(/PUBLIC_WEB_URL must be an exact origin/);
    const bodySlash = authDeploymentProblems({
      ...base,
      cookieMode: false,
      webOrigin: 'https://www.example.test/',
    });
    expect(bodySlash.join(' ')).toMatch(/PUBLIC_WEB_URL must be an exact origin/);
    const apiSlash = authDeploymentProblems({ ...base, apiOrigin: 'https://api.example.test/api/v1/' });
    expect(apiSlash.join(' ')).toMatch(/PUBLIC_API_URL must not end with a trailing slash/);
    const httpCors = authDeploymentProblems({
      ...base,
      production: true,
      corsOrigins: ['https://www.example.test', 'http://admin.example.test'],
    });
    expect(httpCors.join(' ')).toMatch(/CORS_ORIGIN must contain only https origins in production/);
  });

  it('computes registrable sites for subdomains, localhost, IPs and public suffixes', () => {
    expect(siteKey('https://www.example.test')).toBe('example.test');
    expect(siteKey('https://api.example.test/deep/path')).toBe('example.test');
    expect(siteKey('https://shop.example.co.uk')).toBe('example.co.uk');
    expect(siteKey('https://localhost:3344')).toBe('localhost');
    expect(siteKey('https://app.localhost:3344')).toBe('app.localhost');
    expect(siteKey('http://127.0.0.1:4000')).toBe('127.0.0.1');
    expect(siteKey('http://[::1]:4000')).toBe('[::1]');
    expect(siteKey('https://example.test')).toBe('example.test');
    expect(siteKey('not a url')).toBeNull();
    expect(siteKey('ftp://example.test')).toBeNull();
    expect(siteKey('https://a.b.example.unknown')).toBeNull();
    expect(siteKey('https://a.unlisted.dev')).toBeNull();
    expect(originsAreSameSite('https://www.example.test', 'https://api.example.test')).toBe(true);
    expect(originsAreSameSite('https://www.example.test', 'https://api.example.org')).toBe(false);
    expect(originsAreSameSite('not a url', 'https://api.example.test')).toBe(false);
  });

  it('accepts a same-site cookie deployment with credentialed CORS', () => {
    expect(authDeploymentProblems(base)).toEqual([]);
  });

  it('reports invalid public origins and a bad CORS list', () => {
    const problems = authDeploymentProblems({
      ...base,
      cookieMode: false,
      webOrigin: 'web.example.test',
      apiOrigin: 'ftp://api.example.test',
      corsOrigins: [],
    });
    expect(problems.join(' ')).toMatch(/PUBLIC_WEB_URL is not an absolute/);
    expect(problems.join(' ')).toMatch(/PUBLIC_API_URL is not an absolute/);
    expect(problems.join(' ')).toMatch(/CORS_ORIGIN must list/);

    const wildcard = authDeploymentProblems({ ...base, corsOrigins: ['*'] });
    expect(wildcard.join(' ')).toMatch(/cannot be "\*"/);
    const invalid = authDeploymentProblems({ ...base, corsOrigins: ['nope'] });
    expect(invalid.join(' ')).toMatch(/without a path, query or trailing slash/);
  });

  it('rejects a cross-site SameSite=Strict pair and http production origins', () => {
    const crossSite = authDeploymentProblems({
      ...base,
      production: true,
      webOrigin: 'https://www.tillsamanas.se',
      apiOrigin: 'https://api.example.test/api/v1',
      corsOrigins: ['https://www.tillsamanas.se'],
    });
    expect(crossSite.join(' ')).toMatch(/cross-site/);

    const insecure = authDeploymentProblems({
      ...base,
      production: true,
      webOrigin: 'http://www.example.test',
      apiOrigin: 'http://api.example.test/api/v1',
    });
    expect(insecure.join(' ')).toMatch(/PUBLIC_WEB_URL must be https/);
    expect(insecure.join(' ')).toMatch(/PUBLIC_API_URL must be https/);
  });

  it('requires the web origin and only same-site origins in credentialed CORS', () => {
    const missingWeb = authDeploymentProblems({
      ...base,
      corsOrigins: ['https://admin.example.test'],
    });
    expect(missingWeb.join(' ')).toMatch(/must include the web origin/);

    const crossSiteCors = authDeploymentProblems({
      ...base,
      corsOrigins: ['https://www.example.test', 'https://console.tillsamanas.se'],
    });
    expect(crossSiteCors.join(' ')).toMatch(/lists a cross-site origin/);
  });

  it('reports an unusable web origin in cookie mode without inventing a site proof', () => {
    const problems = authDeploymentProblems({
      ...base,
      webOrigin: 'not-an-origin',
      corsOrigins: ['https://www.example.test'],
    });
    expect(problems.join(' ')).toMatch(/PUBLIC_WEB_URL is not an absolute/);
    expect(problems.join(' ')).not.toMatch(/Cannot prove a site boundary for not-an-origin/);
  });

  it('reports an unusable API origin in cookie mode without evaluating CORS same-site', () => {
    const problems = authDeploymentProblems({
      ...base,
      apiOrigin: 'not-an-origin',
      corsOrigins: ['not-an-origin'],
    });
    expect(problems.join(' ')).toMatch(/PUBLIC_API_URL is not an absolute/);
    expect(problems.join(' ')).toMatch(/CORS_ORIGIN must contain exact http\(s\) origins/);
  });

  it('keeps the browser CORS baseline in body mode but skips cookie-only checks', () => {
    const problems = authDeploymentProblems({
      ...base,
      cookieMode: false,
      webOrigin: 'https://www.example.se',
      apiOrigin: 'https://api.example.org/api/v1',
      corsOrigins: ['https://console.example.org'],
    });
    expect(problems.join(' ')).toMatch(/CORS_ORIGIN must include the web origin/);
    expect(problems.join(' ')).not.toMatch(/cross-site|SameSite=Strict|must be https/);

    expect(
      authDeploymentProblems({
        ...base,
        cookieMode: false,
        corsOrigins: ['https://www.example.test'],
      })
    ).toEqual([]);
  });

  it('treats listed private public suffixes as site boundaries', () => {
    expect(originsAreSameSite('https://a.github.io', 'https://b.github.io')).toBe(false);
    expect(originsAreSameSite('https://a.github.io', 'https://a.github.io')).toBe(true);
    expect(originsAreSameSite('https://a.repl.co', 'https://b.repl.co')).toBe(false);
    expect(originsAreSameSite('https://a.surge.sh', 'https://b.surge.sh')).toBe(false);
  });

  it('proves site boundaries with explicit longest matching policy entries', () => {
    const custom = {
      refreshCookie: {
        name: 'tills_refresh',
        path: '/api/v1/auth',
        sameSite: 'strict',
        secure: true,
        httpOnly: true,
      },
      sites: ['www.example.test', 'example.test'],
      multiLabelPublicSuffixes: ['example.co.uk', 'co.uk', 'github.io'],
    };
    expect(sharedSiteKey('https://www.example.test', custom)).toBe('www.example.test');
    expect(sharedSiteKey('https://shop.example.co.uk', custom)).toBe('shop.example.co.uk');
    expect(sharedSiteKey('https://github.io', custom)).toBeNull();
    expect(sharedSiteKey('https://www.example.test', { ...custom, sites: undefined })).toBeNull();
    expect(sharedSiteKey('https://www.example.test', { ...custom, multiLabelPublicSuffixes: undefined })).toBe('www.example.test');
    expect(siteProofProblem('not a url', custom)).toMatch(/the exact registrable domain/);
    expect(siteProofProblem('https://localhost', custom)).toMatch(/the exact registrable domain/);
    const threeLabel = siteProofProblem('https://a.foo.example.dev', custom);
    expect(threeLabel).toContain('"foo.example.dev"');
    expect(threeLabel).not.toContain('"example.dev"');
    expect(siteProofProblem('https://unlisted.dev', custom)).toContain('"unlisted.dev"');
  });

  it('rejects a production fallback to development CORS defaults', () => {
    const problems = authDeploymentProblems({
      ...base,
      production: true,
      corsExplicit: false,
    });
    expect(problems.join(' ')).toMatch(/CORS_ORIGIN must list the allowed web origin/);
  });

  it('fails closed when an origin has no explicit site boundary', () => {
    const problems = authDeploymentProblems({
      ...base,
      webOrigin: 'https://a.unlisted.dev',
      apiOrigin: 'https://b.unlisted.dev/api/v1',
      corsOrigins: ['https://a.unlisted.dev'],
    });
    expect(problems.join(' ')).toMatch(/Cannot prove a site boundary for https:\/\/a\.unlisted\.dev/);
    expect(problems.join(' ')).toMatch(/"unlisted\.dev"/);
    expect(problems.join(' ')).toMatch(/multiLabelPublicSuffixes/);
    expect(problems.join(' ')).toMatch(/same-site web\/API origin pair/);
  });
});
