import { enumQuery, json, operation } from './swagger.helpers';

export const uploadsPaths = {
  '/uploads/image': {
    post: operation('Uploads', 'Upload and optimize an image (WebP, EXIF-stripped)', {
      auth: 'member',
      description:
        'Accepts raw JPEG, PNG or WebP bytes (max 5 MB), verifies magic bytes, strips EXIF/GPS metadata, resizes and converts to WebP.',
      params: [enumQuery('kind', ['avatar', 'event'], 'Target image preset (default event).')],
      responses: { 201: json('Optimized WebP image URL and dimensions.') },
      errors: [400, 401],
    }),
  },
};
