/**
 * The version is stored with the acceptance timestamp at registration. When
 * the public guidelines change materially, bump this string and existing
 * members can be asked to accept the new version instead of silently being
 * treated as having agreed to text they never saw.
 */
export const COMMUNITY_GUIDELINES_VERSION = '2026-12-01';

export const REPORT_REASONS = [
  'HARASSMENT',
  'SPAM',
  'FAKE_PROFILE',
  'INAPPROPRIATE_CONTENT',
  'SAFETY_RISK',
  'OTHER',
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number];
