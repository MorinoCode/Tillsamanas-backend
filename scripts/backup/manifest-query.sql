-- Non-secret row counts and content fingerprints used by both the backup
-- script and the restore drill. Never add plaintext message/evidence content:
-- only counts and one-way content hashes belong in a manifest.
SELECT 'User|' || count(*) FROM "User"
UNION ALL SELECT 'Event|' || count(*) FROM "Event"
UNION ALL SELECT 'Message|' || count(*) FROM "Message"
UNION ALL SELECT 'Session|' || count(*) FROM "Session"
UNION ALL SELECT 'AuthToken|' || count(*) FROM "AuthToken"
UNION ALL SELECT 'EventAttendee|' || count(*) FROM "EventAttendee"
UNION ALL SELECT 'ChatConversation|' || count(*) FROM "ChatConversation"
UNION ALL SELECT 'Report|' || count(*) FROM "Report"
UNION ALL SELECT 'ModerationAction|' || count(*) FROM "ModerationAction"
UNION ALL SELECT 'EmailOutbox|' || count(*) FROM "EmailOutbox"
UNION ALL SELECT 'Moderator|' || count(*) FROM "Moderator"
UNION ALL SELECT 'ModeratorSession|' || count(*) FROM "ModeratorSession"
UNION ALL SELECT 'ModeratorMfaChallenge|' || count(*) FROM "ModeratorMfaChallenge"
UNION ALL SELECT 'ModeratorAuthEvent|' || count(*) FROM "ModeratorAuthEvent"
UNION ALL SELECT 'users|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || coalesce(name, '') || ':' || coalesce(email, '') || ':' || coalesce(password, ''),
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "User"
UNION ALL SELECT 'events|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || coalesce(title, '') || ':' || coalesce(venue, '') || ':' ||
  coalesce("privateVenue", '') || ':' || coalesce(description, '') || ':' || "startsAt"::text,
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "Event"
UNION ALL SELECT 'messages|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "conversationId"::text || ':' || "senderId"::text || ':' || coalesce(text, '') || ':' ||
  "isRead"::text || ':' || coalesce("hiddenAt"::text, '') || ':' || coalesce("hiddenReason", '') || ':' ||
  coalesce("clientMessageId", '') || ':' || "isSystem"::text || ':' || "createdAt"::text,
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "Message"
UNION ALL SELECT 'attendees|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "eventId"::text || ':' || "userId"::text || ':' || "joinedAt"::text || ':' ||
  status::text || ':' || coalesce("decidedAt"::text, '') || ':' || coalesce("decisionReason", ''),
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "EventAttendee"
UNION ALL SELECT 'conversations|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "user1Id"::text || ':' || "user2Id"::text || ':' || "pairKey" || ':' || "inviteId"::text || ':' ||
  "contextType"::text || ':' || "contextTitle" || ':' || "createdAt"::text || ':' || "updatedAt"::text,
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "ChatConversation"
UNION ALL SELECT 'reports|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "reporterId"::text || ':' || "targetType"::text || ':' ||
  "targetId" || ':' || coalesce("targetUserId", '') || ':' || reason || ':' || coalesce(details, '') ||
  ':' || status::text || ':' || coalesce(evidence::text, '') || ':' || coalesce("readAt"::text, '') ||
  ':' || "createdAt"::text || ':' || coalesce("resolvedAt"::text, '') || ':' || coalesce("resolvedBy", '') ||
  ':' || coalesce("resolutionNote", ''),
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "Report"
UNION ALL SELECT 'moderation_actions|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "moderatorId"::text || ':' || action::text || ':' ||
  "targetType"::text || ':' || "targetId" || ':' || coalesce(reason, '') || ':' ||
  coalesce(metadata::text, '') || ':' || "createdAt"::text,
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "ModerationAction"
UNION ALL SELECT 'email_outbox|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "to" || ':' || "dedupeKey" || ':' || status || ':' || coalesce(subject, '') || ':' ||
  coalesce(text, '') || ':' || kind || ':' || coalesce("userId", '') || ':' || coalesce(locale, '') || ':' ||
  attempts::text || ':' || "nextAttemptAt"::text || ':' || coalesce("lastError", '') || ':' ||
  "createdAt"::text || ':' || coalesce("sentAt"::text, ''),
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "EmailOutbox"
UNION ALL SELECT 'sessions|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "userId"::text || ':' || "tokenHash" || ':' || coalesce("userAgent", '') || ':' ||
  "createdAt"::text || ':' || "lastUsedAt"::text || ':' || "expiresAt"::text || ':' || coalesce("revokedAt"::text, ''),
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "Session"
UNION ALL SELECT 'auth_tokens|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "userId"::text || ':' || type::text || ':' || "tokenHash" || ':' ||
  "expiresAt"::text || ':' || coalesce("usedAt"::text, '') || ':' || "createdAt"::text,
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "AuthToken"
UNION ALL SELECT 'moderator_sessions|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "moderatorId"::text || ':' || coalesce(ip, '') || ':' || coalesce("userAgent", '') || ':' ||
  "createdAt"::text || ':' || "lastSeenAt"::text || ':' || "idleExpiresAt"::text || ':' || "absoluteExpiresAt"::text || ':' ||
  coalesce("reauthenticatedAt"::text, '') || ':' || coalesce("revokedAt"::text, '') || ':' || coalesce("revokedReason", ''),
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "ModeratorSession"
UNION ALL SELECT 'moderator_mfa|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || "moderatorId"::text || ':' || "expiresAt"::text || ':' || attempts::text || ':' ||
  coalesce("usedAt"::text, '') || ':' || "createdAt"::text,
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "ModeratorMfaChallenge"
UNION ALL SELECT 'moderator_auth|' || encode(sha256(convert_to(coalesce(string_agg(
  id::text || ':' || event::text || ':' || coalesce(email, '') || ':' || coalesce("moderatorId"::text, '') || ':' ||
  coalesce("sessionId", '') || ':' || coalesce(ip, '') || ':' || coalesce("userAgent", '') || ':' ||
  coalesce(reason, '') || ':' || coalesce(metadata::text, '') || ':' || coalesce("expiresAt"::text, '') || ':' ||
  "createdAt"::text,
  ',' ORDER BY id
), ''), 'UTF8')), 'hex') FROM "ModeratorAuthEvent"
