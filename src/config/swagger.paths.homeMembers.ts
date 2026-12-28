import { json, operation } from './swagger.helpers';

export const homeMembersPaths = {
  '/home-members': {
    get: operation('HomeMembers', 'List the active home page member cards', {
      responses: { 200: json('Active cards with photo, optional age and text per language.') },
    }),
  },
};
