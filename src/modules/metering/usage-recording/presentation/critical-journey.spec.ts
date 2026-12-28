import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { PUBLIC_ROUTES, publicRouteFamily } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { criticalJourneyForRequest } from './critical-journey';

describe('public route families', () => {
  it('groups the two Speaking grading-job routes outside graded requests', () => {
    for (const id of [
      'speaking.gradingJobs.create',
      'speaking.gradingJobs.get',
    ] as const) {
      const { method, path } = PUBLIC_ROUTES[id];
      expect(publicRouteFamily(id)).toBe('speaking.gradingJobs');
      expect(
        criticalJourneyForRequest(method, path, undefined),
      ).toBeUndefined();
    }
  });
});

describe('criticalJourneyForRequest', () => {
  it('identifies graded, authentication, organization, and API-key journeys', () => {
    const grade = OPERATION_CATALOG['writing.task1.grade'];
    const exercise = OPERATION_CATALOG['writing.v2.micro-exercises.create'];
    const login = PUBLIC_ROUTES['auth.login'];
    const organization = PUBLIC_ROUTES['organizations.create'];
    const apiKey = PUBLIC_ROUTES['organizations.apiKeys.create'];

    expect(
      criticalJourneyForRequest(
        grade.method,
        grade.path,
        'writing.task1.grade',
      ),
    ).toBe('graded_request');
    expect(
      criticalJourneyForRequest(
        exercise.method,
        exercise.path,
        'writing.v2.micro-exercises.create',
      ),
    ).toBe('graded_request');
    for (const id of [
      'speaking.v2.response-get',
      'speaking.v2.part-get',
      'speaking.v2.test-get',
    ] as const) {
      const read = OPERATION_CATALOG[id];
      expect(
        criticalJourneyForRequest(read.method, read.path, id),
      ).toBeUndefined();
    }
    expect(criticalJourneyForRequest(login.method, login.path, undefined)).toBe(
      'authentication',
    );
    expect(
      criticalJourneyForRequest(
        organization.method,
        organization.path,
        undefined,
      ),
    ).toBe('organization_management');
    expect(
      criticalJourneyForRequest(apiKey.method, apiKey.path, undefined),
    ).toBe('api_key_management');
    for (const [[routeId, route], journey] of [
      [['auth.login', login], 'authentication'],
      [['organizations.create', organization], 'organization_management'],
      [['organizations.apiKeys.create', apiKey], 'api_key_management'],
    ] as const) {
      for (const path of compatibleRoutePaths(routeId)) {
        expect(criticalJourneyForRequest(route.method, path, undefined)).toBe(
          journey,
        );
      }
    }
  });

  it('leaves unmatched routes outside the declared SLO journeys', () => {
    expect(criticalJourneyForRequest('GET', '/not-a-route', undefined)).toBe(
      undefined,
    );
  });
});
