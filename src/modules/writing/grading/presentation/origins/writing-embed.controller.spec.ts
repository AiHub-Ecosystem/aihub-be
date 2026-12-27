import type { FastifyReply } from 'fastify';

import type { RequestEnvironmentConfig } from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import type { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import type { WritingEmbedBundleStoragePort } from '@/modules/writing/grading/application/writing-embed-bundle.port';
import type { WritingEmbedConfigRepositoryPort } from '@/modules/writing/grading/application/writing-embed-config.port';
import { WritingEmbedController } from './writing-embed.controller';

describe('WritingEmbedController entry CSP', () => {
  it.each([
    'https://*.example.com',
    'https://a.example.com;script-src',
    'https://a.example.com,b.example.com',
    "https://a.example.com'x",
    'https://[::1]',
  ])(
    'refuses a stored origin that no longer passes validation: %s',
    async (origin) => {
      const configs: Pick<WritingEmbedConfigRepositoryPort, 'findByEmbedId'> = {
        findByEmbedId: async () => ({
          embedId: 'emb_01J00000000000000000000000',
          organizationId: 'org_acme',
          environment: 'production',
          origins: [origin],
        }),
      };
      const open = jest.fn();
      const bundle: jest.Mocked<WritingEmbedBundleStoragePort> = { open };
      const sessions = { isEnabled: () => true } as WritingEmbedSessions;
      const controller = new WritingEmbedController(
        configs as WritingEmbedConfigRepositoryPort,
        bundle,
        {
          NODE_ENV: 'test',
          AIHUB_ALLOW_UNAUTHENTICATED_DEV: false,
          AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
          AIHUB_PRODUCTION_HOST: 'production.test.example',
        } as RequestEnvironmentConfig,
        sessions,
      );
      const status = jest.fn().mockReturnThis();
      const header = jest.fn().mockReturnThis();
      const send = jest.fn().mockReturnThis();
      const reply = { status, header, send } as unknown as FastifyReply;

      await controller.entry(
        {
          headers: { host: 'production.test.example' },
          raw: {
            url: `/embed/writing-micro/v1?e=emb_01J00000000000000000000000&parent=${encodeURIComponent(origin)}`,
          },
        } as AuthenticatedRequest,
        reply,
        {
          e: 'emb_01J00000000000000000000000',
          parent: origin,
        },
      );

      expect(status).toHaveBeenCalledWith(404);
      expect(header).toHaveBeenCalledWith(
        'Content-Security-Policy',
        "frame-ancestors 'none'",
      );
      expect(open).not.toHaveBeenCalled();
    },
  );
});
