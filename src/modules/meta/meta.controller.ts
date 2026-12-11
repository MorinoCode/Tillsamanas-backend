import { Response } from 'express';
import { CITY_NAMES } from '../../data/cities';
import {
  COMMUNITY_GUIDELINES_VERSION,
  REPORT_REASONS,
} from '../../services/guidelines';

export const MetaController = {
  guidelines(_req: unknown, res: Response) {
    return res.status(200).json({
      success: true,
      data: {
        version: COMMUNITY_GUIDELINES_VERSION,
        reportReasons: REPORT_REASONS,
      },
    });
  },

  cities(_req: unknown, res: Response) {
    return res.status(200).json({ success: true, data: CITY_NAMES });
  },
};
