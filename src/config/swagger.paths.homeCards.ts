import { json, operation } from './swagger.helpers';

export const homeCardsPaths = {
  '/home-cards': {
    get: operation('HomeCards', 'List the active home page cards in display order', {
      responses: { 200: json('Active cards with image, link and text per language.') },
    }),
  },
};
