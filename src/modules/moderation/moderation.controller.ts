import { analyticsMethods } from './moderation.analytics.controller';
import { authMethods } from './moderation.auth.controller';
import { consoleMethods } from './moderation.console.controller';
import { enforcementMethods } from './moderation.enforcement.controller';
import { homeCardMethods } from './moderation.homeCards.controller';
import { homeMemberMethods } from './moderation.homeMembers.controller';
import { memberMethods } from './moderation.members.controller';
import { reportMethods } from './moderation.reports.controller';

/**
 * Public surface of the moderation module. The handlers live in focused modules
 * (auth, reports, enforcement, console). Every key is listed here so a handler
 * exported by mistake cannot become an HTTP endpoint, and a reviewer can see
 * the whole surface without opening four files.
 */
export const ModerationController = {
  login: authMethods.login,
  reauth: authMethods.reauth,
  logout: authMethods.logout,
  sessions: authMethods.sessions,
  revokeSession: authMethods.revokeSession,
  revokeOtherSessions: authMethods.revokeOtherSessions,
  me: authMethods.me,
  authEvents: authMethods.authEvents,
  listReports: reportMethods.listReports,
  getReport: reportMethods.getReport,
  reportEvidence: reportMethods.reportEvidence,
  readReport: reportMethods.readReport,
  resolveReport: reportMethods.resolveReport,
  dismissReport: reportMethods.dismissReport,
  listHostReviews: reportMethods.listHostReviews,
  decideHostReview: reportMethods.decideHostReview,
  hideMessage: enforcementMethods.hideMessage,
  restoreMessage: enforcementMethods.restoreMessage,
  hideEvent: enforcementMethods.hideEvent,
  restoreEvent: enforcementMethods.restoreEvent,
  searchMembers: memberMethods.searchMembers,
  suspendUser: enforcementMethods.suspendUser,
  unsuspendUser: enforcementMethods.unsuspendUser,
  consoleHtml: consoleMethods.consoleHtml,
  consoleCss: consoleMethods.consoleCss,
  consoleScript: consoleMethods.consoleScript,
  listAppeals: consoleMethods.listAppeals,
  getAppeal: consoleMethods.getAppeal,
  decideAppeal: consoleMethods.decideAppeal,
  actions: consoleMethods.actions,
  stats: consoleMethods.stats,
  analytics: analyticsMethods.analytics,
  listHomeCards: homeCardMethods.listHomeCards,
  createHomeCard: homeCardMethods.createHomeCard,
  updateHomeCard: homeCardMethods.updateHomeCard,
  deleteHomeCard: homeCardMethods.deleteHomeCard,
  reorderHomeCards: homeCardMethods.reorderHomeCards,
  uploadHomeCardImage: homeCardMethods.uploadHomeCardImage,
  listHomeMembers: homeMemberMethods.listHomeMembers,
  createHomeMember: homeMemberMethods.createHomeMember,
  updateHomeMember: homeMemberMethods.updateHomeMember,
  deleteHomeMember: homeMemberMethods.deleteHomeMember,
};
