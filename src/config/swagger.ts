import { swaggerComponents } from './swagger.components';
import { appealsPaths } from './swagger.paths.appeals';
import { authPaths } from './swagger.paths.auth';
import { chatPaths } from './swagger.paths.chat';
import { emailPaths } from './swagger.paths.email';
import { eventsPaths } from './swagger.paths.events';
import { homeCardsPaths } from './swagger.paths.homeCards';
import { homeMembersPaths } from './swagger.paths.homeMembers';
import { invitesPaths } from './swagger.paths.invites';
import { metaPaths } from './swagger.paths.meta';
import { moderationPaths } from './swagger.paths.moderation';
import { notificationsPaths } from './swagger.paths.notifications';
import { reportsPaths } from './swagger.paths.reports';
import { usersPaths } from './swagger.paths.users';
import { uploadsPaths } from './swagger.paths.uploads';
import { webhooksPaths } from './swagger.paths.webhooks';

/**
 * OpenAPI 3 contract for every mounted `/api/v1` operation.
 *
 * The document is assembled from per-domain path modules and shared schemas so
 * an operation cannot quietly copy a shape that has already drifted.
 * `scripts/contract/snapshot.mjs` enforces two invariants on every check:
 *
 *   1. every mounted v1 route appears here, and
 *   2. every documented operation is still mounted.
 */
export const swaggerDocument = {
  openapi: '3.0.0',
  info: {
    title: 'Tillsamanas API (Sweden Edition)',
    version: '1.0.0',
    description:
      'Backend API for the Tillsamanas web client. Native iOS and Android clients are planned, not part of this repository yet.',
  },
  servers: [
    {
      url: 'http://localhost:4000/api/v1',
      description: 'Local development server',
    },
  ],
  tags: [
    { name: 'Auth', description: 'Member registration, sign-in, recovery and sessions.' },
    { name: 'Users', description: 'Profiles, discovery, blocks and account security.' },
    { name: 'Events', description: 'Event feed, hosting, RSVP and attendance decisions.' },
    { name: 'Invites', description: 'Event and plan invitations.' },
    { name: 'Chat', description: 'Accepted-invitation direct messages.' },
    { name: 'Email', description: 'Capability-token email preference pages.' },
    { name: 'HomeCards', description: 'Editorial cards of the home page carousel.' },
    { name: 'HomeMembers', description: 'Editorial member cards of the home page.' },
    { name: 'Meta', description: 'Public reference data.' },
    { name: 'Notifications', description: 'In-app notification inbox.' },
    { name: 'Reports', description: 'Member safety reports.' },
    { name: 'Appeals', description: 'Public suspension-appeal pages.' },
    { name: 'Moderation', description: 'Internal moderation console and API.' },
    { name: 'Uploads', description: 'Optimized WebP image uploads.' },
    { name: 'Webhooks', description: 'Provider callbacks.' },
  ],
  components: swaggerComponents,
  paths: {
      ...appealsPaths,
      ...authPaths,
      ...chatPaths,
      ...emailPaths,
      ...eventsPaths,
      ...homeCardsPaths,
      ...homeMembersPaths,
      ...invitesPaths,
      ...metaPaths,
      ...moderationPaths,
      ...notificationsPaths,
      ...reportsPaths,
      ...usersPaths,
      ...uploadsPaths,
      ...webhooksPaths,
  },
};
