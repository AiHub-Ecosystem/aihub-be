import type { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import { AuthModule } from '@/modules/auth/auth.module';
import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { SEAWEEDFS_S3_CLIENT } from '@/modules/secrets/application/seaweedfs-s3-client.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import {
  UPLOAD_SESSION_SERVICE,
  UPLOAD_SESSION_SWEEP,
  UploadSessionService,
  type UploadSessionServicePort,
  UploadSessionSweep,
} from '@/modules/uploads/public';
import {
  AVATAR_REPOSITORY,
  type AvatarRepositoryPort,
} from './application/avatar-repository.port';
import {
  AVATAR_STORAGE,
  type AvatarStoragePort,
} from './application/avatar-storage.port';
import { AvatarErasure } from './application/lifecycle/avatar-erasure';
import { AvatarOrphanSweep } from './application/lifecycle/avatar-orphan-sweep';
import { AvatarCoreRepositoryAdapter } from './application/upload/avatar-upload-session.adapters';
import { AvatarCoreCandidateSource } from './application/upload/avatar-upload-session.candidates';
import {
  avatarUploadSessionPolicy,
  avatarUploadSessionVerification,
} from './application/upload/avatar-upload-session.policy';
import { AvatarCoreStorageAdapter } from './application/upload/avatar-upload-session.storage-adapter';
import { AvatarUploadService } from './application/upload/avatar-upload.service';
import { type AvatarContentType } from './domain/avatar';
import { PostgresAvatarRepository } from './infrastructure/postgres-avatar.repository';
import { S3AvatarStorage } from './infrastructure/s3-avatar.storage';
import { AvatarController } from './presentation/avatar.controller';

@Module({
  imports: [
    RuntimeConfigurationModule,
    AuthModule,
    PersistenceModule,
    SecretsModule,
  ],
  controllers: [AvatarController],
  providers: [
    {
      provide: AvatarErasure,
      inject: [AVATAR_REPOSITORY, AVATAR_STORAGE],
      useFactory: (avatars: AvatarRepositoryPort, storage: AvatarStoragePort) =>
        new AvatarErasure(avatars, storage),
    },
    {
      provide: AVATAR_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (runtime: PrismaClientHolder): AvatarRepositoryPort =>
        new PostgresAvatarRepository(runtime.prisma),
    },
    {
      provide: AVATAR_STORAGE,
      inject: [SEAWEEDFS_S3_CLIENT, appConfig.KEY],
      useFactory: (
        client: S3Client | undefined,
        configuration: ConfigType<typeof appConfig>,
      ): AvatarStoragePort =>
        new S3AvatarStorage(client, {
          bucket: configuration.SEAWEEDFS_USER_ASSET_BUCKET,
          environment:
            configuration.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox'
              ? 'sandbox'
              : 'production',
          ...(configuration.SEAWEEDFS_USER_ASSET_STAGING_BUCKET === undefined
            ? {}
            : {
                stagingBucket:
                  configuration.SEAWEEDFS_USER_ASSET_STAGING_BUCKET,
              }),
        }),
    },
    {
      provide: UPLOAD_SESSION_SERVICE,
      inject: [AVATAR_REPOSITORY, AVATAR_STORAGE],
      useFactory: (
        avatars: AvatarRepositoryPort,
        storage: AvatarStoragePort,
      ) => {
        const storageAdapter = new AvatarCoreStorageAdapter(storage);
        return new UploadSessionService<AvatarContentType, 'production'>(
          new AvatarCoreRepositoryAdapter(avatars, undefined, storageAdapter),
          storageAdapter,
          avatarUploadSessionPolicy(),
          prefixedIdGenerator('ava_'),
          undefined,
          avatarUploadSessionVerification(),
        );
      },
    },
    {
      provide: UPLOAD_SESSION_SWEEP,
      inject: [AVATAR_REPOSITORY, AVATAR_STORAGE],
      useFactory: (
        avatars: AvatarRepositoryPort,
        storage: AvatarStoragePort,
      ) => {
        const policy = avatarUploadSessionPolicy();
        return new UploadSessionSweep(
          new AvatarCoreRepositoryAdapter(avatars),
          new AvatarCoreStorageAdapter(storage),
          policy,
          2_000,
          2,
          new AvatarCoreCandidateSource(avatars, storage),
        );
      },
    },
    // Published for the operator sweep (`avatar:sweep`), which builds its own
    // instance from CLI-constructed adapters rather than booting Nest.
    {
      provide: AvatarOrphanSweep,
      inject: [AVATAR_REPOSITORY, AVATAR_STORAGE, UPLOAD_SESSION_SWEEP],
      useFactory: (
        avatars: AvatarRepositoryPort,
        storage: AvatarStoragePort,
        core: UploadSessionSweep,
      ): AvatarOrphanSweep => new AvatarOrphanSweep(avatars, storage, core),
    },
    {
      provide: AvatarUploadService,
      inject: [AVATAR_REPOSITORY, AVATAR_STORAGE, UPLOAD_SESSION_SERVICE],
      useFactory: (
        avatars: AvatarRepositoryPort,
        storage: AvatarStoragePort,
        core: UploadSessionServicePort<AvatarContentType, 'production'>,
      ): AvatarUploadService => new AvatarUploadService(avatars, storage, core),
    },
  ],
  exports: [AvatarErasure, AvatarOrphanSweep],
})
export class AvatarModule {}
