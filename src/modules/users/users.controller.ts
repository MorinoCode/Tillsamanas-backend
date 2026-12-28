import { discoveryMethods } from './users.discovery.controller';
import { followMethods } from './users.follows';
import { profileMethods } from './users.profile.controller';
import { safetyMethods } from './users.safety.controller';

/**
 * Public surface of the users module. The handlers live in focused modules
 * (profile and erasure, discovery, safety). Every key is listed here so a
 * handler that is exported by mistake cannot become an HTTP endpoint, and a
 * reviewer can see the whole surface without opening three files.
 */
export const UsersController = {
  getMe: profileMethods.getMe,
  updateMe: profileMethods.updateMe,
  exportMe: profileMethods.exportMe,
  deleteMe: profileMethods.deleteMe,
  getNearby: discoveryMethods.getNearby,
  getPreview: discoveryMethods.getPreview,
  getRandom: discoveryMethods.getRandom,
  getUserById: discoveryMethods.getUserById,
  requestHostReview: safetyMethods.requestHostReview,
  blockUser: safetyMethods.blockUser,
  unblockUser: safetyMethods.unblockUser,
  listBlocks: safetyMethods.listBlocks,
  followHost: followMethods.followHost,
  unfollowHost: followMethods.unfollowHost,
  listFollowing: followMethods.listFollowing,
};
