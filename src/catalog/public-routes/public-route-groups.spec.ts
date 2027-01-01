import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findPublicApiMajor } from '@/catalog/majors/public-api-majors';
import { statesMigrationEnd, v2GuideSections } from '@/catalog/migration-guide';
import {
  OPERATION_IDS,
  isOperationId,
  operationEntries,
} from '@/catalog/operations/operation-id';
import {
  PUBLIC_ROUTES,
  isPublicRouteId,
  publicRouteEntries,
  publicRouteFamily,
} from '@/catalog/public-routes';
import {
  compatibleRoutePaths,
  routeCompatibilityMatrix,
} from '@/catalog/route-compatibility';
import { isRecord } from '@/common/is-record';
import { buildOpenApiDocument } from '@/openapi/document/build-openapi-document';
import { toOpenApiPath } from '@/openapi/shared/openapi-path';
import { servedRouteShapes } from '../../../test/support/fixtures/route-handler-statuses';
import { AUTH_PUBLIC_ROUTES, WEB_SESSION_PUBLIC_ROUTES } from './auth';
import {
  AVATAR_PUBLIC_ROUTES,
  ME_PUBLIC_ROUTES,
  SANDBOX_PUBLIC_ROUTES,
} from './identity';
import { ORGANIZATION_CONTROL_PUBLIC_ROUTES } from './organization-control';
import { ORGANIZATION_END_USER_ERASURE_PUBLIC_ROUTES } from './organization-end-user-erasures';
import { ORGANIZATION_MEMBERS_PUBLIC_ROUTES } from './organization-members';
import { ORGANIZATION_WRITING_EMBED_ORIGIN_PUBLIC_ROUTES } from './organization-writing-embed-origins';
import { REFERENCE_PUBLIC_ROUTES } from './reference';
import {
  SPEAKING_AUDIO_UPLOAD_PUBLIC_ROUTES,
  SPEAKING_GRADING_JOB_PUBLIC_ROUTES,
} from './speaking';
import {
  WRITING_EMBED_SESSION_PUBLIC_ROUTES,
  WRITING_PRACTICE_PUBLIC_ROUTES,
  WRITING_PUBLIC_ROUTES,
} from './writing';

const GROUP_ROUTES = [
  REFERENCE_PUBLIC_ROUTES,
  SPEAKING_GRADING_JOB_PUBLIC_ROUTES,
  SPEAKING_AUDIO_UPLOAD_PUBLIC_ROUTES,
  WRITING_PUBLIC_ROUTES,
  WRITING_PRACTICE_PUBLIC_ROUTES,
  WRITING_EMBED_SESSION_PUBLIC_ROUTES,
  AVATAR_PUBLIC_ROUTES,
  ORGANIZATION_MEMBERS_PUBLIC_ROUTES,
  ORGANIZATION_CONTROL_PUBLIC_ROUTES,
  ORGANIZATION_WRITING_EMBED_ORIGIN_PUBLIC_ROUTES,
  ORGANIZATION_END_USER_ERASURE_PUBLIC_ROUTES,
  AUTH_PUBLIC_ROUTES,
  ME_PUBLIC_ROUTES,
  WEB_SESSION_PUBLIC_ROUTES,
  SANDBOX_PUBLIC_ROUTES,
] as const;

/** Independent snapshot of the declared public routes, in document order. */
const EXPECTED_PUBLIC_ROUTE_IDS = [
  'speaking.questions',
  'writing.v2.task1.templates',
  'writing.v2.task2.templates',
  'speaking.v2.library',
  'listening.v2.tests',
  'reading.v2.tests',
  'listening.v2.tests.get',
  'reading.v2.tests.get',
  'speaking.gradingJobs.create',
  'speaking.gradingJobs.get',
  'speaking.audioUploads.create',
  'speaking.audioUploads.refresh',
  'speaking.audioUploads.complete',
  'writing.chartUploads.create',
  'writing.chartUploads.refresh',
  'writing.chartUploads.complete',
  'writing.practiceExercises.get',
  'writing.practiceExercises.attempts.create',
  'writing.practiceExercises.attempts.list',
  'writing.embedSessions.create',
  'me.avatar.uploads.create',
  'me.avatar.uploads.complete',
  'me.avatar.read',
  'me.avatar.remove',
  'organizations.create',
  'organizations.rename',
  'organizations.me.members.list',
  'organizations.members.list',
  'organizations.invitations.list',
  'organizations.invitations.create',
  'organizations.invitations.revoke',
  'organizations.invitations.accept',
  'organizations.members.change_role',
  'organizations.members.disable',
  'organizations.members.transfer',
  'organizations.apiKeys.list',
  'organizations.apiKeys.create',
  'organizations.apiKeys.revoke',
  'organizations.apiKeys.rotate',
  'organizations.identityConfig.set',
  'organizations.identityConfig.read',
  'organizations.auditEvents.list',
  'organizations.writingEmbedOrigins.list',
  'organizations.writingEmbedOrigins.add',
  'organizations.writingEmbedOrigins.remove',
  'organizations.endUserErasures.start',
  'organizations.endUserErasures.get',
  'auth.register',
  'auth.login',
  'auth.mfa.enrollment',
  'auth.mfa.enrollment.confirm',
  'auth.mfa.remove',
  'auth.mfa.status',
  'auth.mfa.recovery_codes.regenerate',
  'auth.verify_email',
  'auth.resend_verification',
  'auth.forgot_password',
  'auth.reset_password',
  'auth.change_password',
  'auth.close_account',
  'auth.refresh',
  'auth.logout',
  'auth.user_access_tokens.revoke',
  'me.profile.read',
  'me.legal-acceptances.create',
  'auth.web_sessions.create',
  'auth.web_sessions.verification',
  'auth.web_sessions.exchange',
  'auth.web_sessions.logout',
  'sandbox.assertions.mint',
  'sandbox.demo-key.trial',
  'sandbox.demo-key.validate',
] as const;

describe('public route registry groups', () => {
  it('publishes a successor or explicit retirement impact for every v1 route', () => {
    const matrix = routeCompatibilityMatrix();
    const v2 = buildOpenApiDocument();
    const paths = isRecord(v2) && isRecord(v2['paths']) ? v2['paths'] : {};
    const v1 = matrix.filter((entry) => entry.major === 1);
    expect(v1).toHaveLength(63);
    expect(
      v1
        .filter((entry) => entry.successor === null)
        .map((entry) => entry.routeId),
    ).toEqual(['speaking.grading-json']);
    expect(
      v1.find((entry) => entry.routeId === 'speaking.grading-json')
        ?.clientImpact,
    ).toContain('ADR-0138');
    for (const target of v1.flatMap((entry) =>
      entry.successor === null ? [] : [entry.successor],
    )) {
      const item = paths[toOpenApiPath(target.path)];
      expect(findPublicApiMajor(target.major)?.status).toBe('supported');
      expect(
        isRecord(item) ? item[target.method.toLowerCase()] : undefined,
      ).toMatchObject({ operationId: target.id });
    }
    for (const entry of v1.filter(
      (candidate) => candidate.successor !== null,
    )) {
      const successor = entry.successor;
      if (successor === null) continue;
      expect(successor.major).toBe(2);
      expect(successor.path.startsWith('/v2/')).toBe(true);
    }
    for (const entry of matrix.filter((candidate) => candidate.major === 2)) {
      for (const dependency of entry.flowDependencies) {
        expect(dependency?.major).toBe(2);
      }
    }
    expect(
      matrix
        .filter((entry) => entry.flowDependencies.length > 0)
        .map((entry) => entry.routeId),
    ).toEqual([
      'speaking.gradingJobs.create',
      'writing.v2.task1.grade',
      'writing.v2.micro-exercises.create',
      'writing.v2.practice-sessions.micro-exercises.create',
      'writing.v2.long-writing-exercises.create',
    ]);
    expect(
      matrix.find((entry) => entry.routeId === 'speaking.v2.question-grading')
        ?.rollbackTarget,
    ).toBe('/v1/ielts/speaking/grading');

    const guide = readFileSync(
      join(__dirname, '../../../docs/integration-guide.md'),
      'utf8',
    );
    for (const section of v2GuideSections(guide)) {
      const mentionedV1Paths = [
        ...new Set(section.match(/`\/v1\/[^`]+`/gu) ?? []),
      ];
      if (mentionedV1Paths.length === 0) continue;
      expect(statesMigrationEnd(section)).toBe(true);
    }
  });

  it('serves compatible control-plane and upload successors alongside v1', () => {
    const served = servedRouteShapes();
    for (const shape of [
      'POST /v2/auth/login',
      'POST /v2/speaking/audio/uploads',
      'POST /v2/ielts/writing/task1/chart-uploads',
    ]) {
      expect(served).toContain(shape);
      expect(served).toContain(shape.replace('/v2/', '/v1/'));
    }
  });

  it('splits into groups with no id declared twice', () => {
    const ids = GROUP_ROUTES.flatMap((group) => Object.keys(group));

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(EXPECTED_PUBLIC_ROUTE_IDS);
  });

  it('keeps every declared public route in the exported registry, in order', () => {
    expect(publicRouteEntries().map(([id]) => id)).toEqual(
      EXPECTED_PUBLIC_ROUTE_IDS,
    );
  });

  it('requires an explicit family for every non-dispatch public route', () => {
    const unclassified = (ids: readonly string[]): string[] =>
      ids.filter((id) => publicRouteFamily(id) === undefined);
    const declared = publicRouteEntries().map(([id]) => id);

    expect(unclassified(declared)).toEqual([]);
    expect(
      unclassified([...declared, 'speaking.gradingJobs.undeclared']),
    ).toEqual(['speaking.gradingJobs.undeclared']);
  });

  it('declares Organization API-key authentication and accepted scopes for Practice Content', () => {
    const practiceContentRoutes = [
      'writing.v2.task1.templates',
      'writing.v2.task2.templates',
      'speaking.v2.library',
      'listening.v2.tests',
      'reading.v2.tests',
      'listening.v2.tests.get',
      'reading.v2.tests.get',
    ] as const;

    for (const routeId of practiceContentRoutes) {
      expect(PUBLIC_ROUTES[routeId]).toMatchObject({
        callerAuth: 'api-key',
        organizationResolution: 'caller',
        requiredScope: 'practice.read',
        acceptedScopes: ['writing.grade', 'speaking.grade', 'writing.exercise'],
        publishedIdentityScope: 'organization',
      });
      expect(
        ([401, 403, 429] as const).every((status) =>
          PUBLIC_ROUTES[routeId].errorStatuses.includes(status),
        ),
      ).toBe(true);
    }
  });

  it('rejects an id declared in both the Operation Catalog and the public registry', () => {
    expect(OPERATION_IDS.filter(isPublicRouteId)).toEqual([]);
    expect(
      publicRouteEntries()
        .map(([id]) => id)
        .filter(isOperationId),
    ).toEqual([]);
  });

  it('covers every controller-served public route exactly once', () => {
    const declared = [
      ...publicRouteEntries().flatMap(([routeId, route]) =>
        compatibleRoutePaths(routeId).map(
          (path) => `${route.method} ${path.replace(/\{([^}]+)\}/g, ':$1')}`,
        ),
      ),
      ...operationEntries().map(
        ([, operation]) =>
          `${operation.method} ${operation.path.replace(/\{([^}]+)\}/g, ':$1')}`,
      ),
    ];
    const duplicates = declared.filter(
      (shape, index) => declared.indexOf(shape) !== index,
    );
    const servedPublic = servedRouteShapes().filter((shape) =>
      / \/v[1-9][0-9]*\//.test(shape),
    );
    const undeclared = servedPublic.filter(
      (shape) => !declared.includes(shape),
    );

    expect(duplicates).toEqual([]);
    expect(undeclared).toEqual([]);
    expect(declared.filter((shape) => !servedPublic.includes(shape))).toEqual(
      [],
    );
  });
});
