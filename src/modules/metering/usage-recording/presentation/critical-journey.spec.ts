import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { PUBLIC_ROUTES, publicRouteFamily } from '@/catalog/public-routes';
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
  });

  it('leaves unmatched routes outside the declared SLO journeys', () => {
    expect(criticalJourneyForRequest('GET', '/not-a-route', undefined)).toBe(
      undefined,
    );
  });
});
