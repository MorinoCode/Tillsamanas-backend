export interface AuthDeploymentPolicy {
  refreshCookie: {
    name: string;
    path: string;
    sameSite: string;
    secure: boolean;
    httpOnly: boolean;
  };
  /** Explicit registrable domains that subdomains share as one site. */
  sites?: string[];
  /** Explicit two-label public/private suffixes that form site boundaries. */
  multiLabelPublicSuffixes?: string[];
}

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

export function parsedOrigin(value: string): URL | null;
export function canonicalOrigin(value: string): string | null;
export function siteKey(origin: string, policy: AuthDeploymentPolicy): string | null;
export function originsAreSameSite(
  a: string,
  b: string,
  policy: AuthDeploymentPolicy
): boolean;
export function siteProofProblem(origin: string, policy: AuthDeploymentPolicy): string;
export function refreshCookiePolicyProblems(
  cookie: Record<string, unknown> | undefined
): string[];
export function authDeploymentProblems(
  input: AuthDeploymentInput,
  policy: AuthDeploymentPolicy
): string[];
