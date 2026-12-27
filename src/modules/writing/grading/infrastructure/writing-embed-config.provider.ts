import { type FactoryProvider } from '@nestjs/common';

import {
  ORGANIZATION_MANAGER_WRITE_AUTHORITY,
  type OrganizationManagerWriteAuthorityPort,
} from '@/modules/identity/membership/public/organization-admission';
import {
  ORGANIZATION_AUDIT_RECORDER,
  type OrganizationAuditRecorderPort,
} from '@/modules/identity/public/organization-audit';
import {
  CONTROL_PLANE_PRISMA_CLIENT,
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  type PrismaClientHolder,
} from '@/modules/persistence/persistence.module';
import {
  WRITING_EMBED_CONFIG_REPOSITORY,
  type WritingEmbedConfigRepositoryPort,
} from '@/modules/writing/grading/application/writing-embed-config.port';
import { PostgresWritingEmbedConfigRepository } from './postgres-writing-embed-config.repository';

export const writingEmbedConfigRepositoryProvider: FactoryProvider<WritingEmbedConfigRepositoryPort> =
  {
    provide: WRITING_EMBED_CONFIG_REPOSITORY,
    inject: [
      CONTROL_PLANE_PRISMA_CLIENT,
      CONTROL_PLANE_READ_PRISMA_CLIENT,
      ORGANIZATION_AUDIT_RECORDER,
      ORGANIZATION_MANAGER_WRITE_AUTHORITY,
    ],
    useFactory: (
      controlPlane: PrismaClientHolder,
      controlPlaneRead: PrismaClientHolder,
      auditRecorder: OrganizationAuditRecorderPort,
      managerAuthority: OrganizationManagerWriteAuthorityPort,
    ): WritingEmbedConfigRepositoryPort =>
      new PostgresWritingEmbedConfigRepository(
        controlPlane.prisma,
        controlPlaneRead.prisma,
        auditRecorder,
        managerAuthority,
      ),
  };
