import type { PrismaClient } from '@/modules/persistence/persistence.module';

export type PrismaMeteringClient = PrismaClient & {
  close?: () => Promise<void>;
};
