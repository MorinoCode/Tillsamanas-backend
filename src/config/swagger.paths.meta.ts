import { json, operation } from './swagger.helpers';

/** meta operations. Values are unchanged from the single-file contract. */
export const metaPaths = {
    '/meta/cities': {
      get: operation('Meta', 'List the controlled city vocabulary', {
        responses: { 200: json('City names accepted by profile and event writes.') },
      }),
    },

    '/meta/guidelines': {
      get: operation('Meta', 'Read the current guidelines version and report reasons', {
        responses: { 200: json('Guidelines version and the report-reason vocabulary.') },
      }),
    },
};
