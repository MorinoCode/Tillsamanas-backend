import { appleAuthHandlers } from './auth.apple';
import { googleAuthHandlers } from './auth.google';
import { registerHandlers } from './auth.register';
import { sessionHandlers } from './auth.session';
import { recoveryHandlers } from './auth.recovery';

export const AuthController = {
  ...registerHandlers,
  ...sessionHandlers,
  ...recoveryHandlers,
  ...googleAuthHandlers,
  ...appleAuthHandlers,
};
