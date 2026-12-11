import policyJson from '../config/authDeploymentPolicy.json';
import {
  authDeploymentProblems as sharedAuthDeploymentProblems,
  canonicalOrigin,
  originsAreSameSite as sharedOriginsAreSameSite,
  refreshCookiePolicyProblems as sharedRefreshCookiePolicyProblems,
  siteKey as sharedSiteKey,
} from './authDeploymentBoundary.mjs';

/**
 * The shared policy value for the refresh-cookie transport and its attributes.
 *
 * The API's runtime capability endpoint, the cookie writer and the release gate
 * all use the same boundary implementation in `authDeploymentBoundary.mjs`.
 * That module is the one owner of the SameSite decision; this file only binds
 * it to the policy bundled in the image.
 */
function displaySameSite(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export const REFRESH_COOKIE_POLICY = Object.freeze({
  name: policyJson.refreshCookie.name,
  path: policyJson.refreshCookie.path,
  // Express' CookieOptions type spells this lowercase; the wire header and the
  // capability payload spell it "Strict". Both are derived from the shared
  // policy file; the production boot guard refuses a weakened file.
  sameSite: policyJson.refreshCookie.sameSite as 'strict',
  sameSiteDisplay: displaySameSite(policyJson.refreshCookie.sameSite),
  secure: policyJson.refreshCookie.secure === true,
  httpOnly: policyJson.refreshCookie.httpOnly === true,
});

export { canonicalOrigin };

export interface AuthDeploymentInput {
  cookieMode: boolean;
  production: boolean;
  webOrigin: string;
  apiOrigin: string;
  corsOrigins: string[];
  /** False when production is falling back to development CORS defaults. */
  corsExplicit?: boolean;
  /** Test seam for proving a weakened shared policy is refused at boot. */
  cookiePolicy?: Record<string, unknown>;
}

/**
 * The policy file is the one owner of the cookie shape. Validate it at boot as
 * well as in the release gate: a manually edited or independently built image
 * must not start with a weakened cookie while the capability advertises a
 * hardened one.
 */
export function refreshCookiePolicyProblems(
  cookie: Record<string, unknown> = policyJson.refreshCookie as unknown as Record<string, unknown>
): string[] {
  return sharedRefreshCookiePolicyProblems(cookie);
}

/** The explicit-policy site boundary used by every caller in this image. */
export function siteKey(origin: string): string | null {
  return sharedSiteKey(origin, policyJson);
}

export function originsAreSameSite(a: string, b: string): boolean {
  return sharedOriginsAreSameSite(a, b, policyJson);
}

/**
 * Returns actionable problems instead of throwing so both the boot guard and
 * the offline release gate can report every mismatch in one run. Empty means
 * the effective configuration is safe for the selected transport.
 */
export function authDeploymentProblems(input: AuthDeploymentInput): string[] {
  return sharedAuthDeploymentProblems(input, policyJson);
}
