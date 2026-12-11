import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/db/prisma';

describe('Prisma client', () => {
  it('exports one configured client instance', () => {
    expect(prisma).toBeInstanceOf(PrismaClient);
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});
