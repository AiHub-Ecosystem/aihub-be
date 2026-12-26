import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { ListOrganizationAuditEventsResponseSchema } from '@/contracts/organization/audit-event';
import {
  type ListOrganizationAuditEventsInput,
  ORGANIZATION_AUDIT_EVENT_READ,
  type OrganizationAuditEventReadPort,
  type OrganizationAuditEventRecord,
} from '@/modules/identity/audit/application/organization-audit-event-read.port';
import {
  OrganizationAdmissionHarness,
  applyOrganizationAdmissionModuleOverrides,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';

export type { OrganizationAuditEventRecord } from '@/modules/identity/audit/application/organization-audit-event-read.port';

export const USER_ID = 'usr_01J00000000000000000000000';
export const ORGANIZATION_ID = 'org_acme';
export const OTHER_ORGANIZATION_ID = 'org_other';
export const REQUEST_ID = 'req_01J00000000000000000000000';
export const AUDIT_URL = `/v1/organizations/${ORGANIZATION_ID}/audit-events`;
export const OTHER_AUDIT_URL = `/v1/organizations/${OTHER_ORGANIZATION_ID}/audit-events`;

export function auditBody(response: { json(): unknown }) {
  return Value.Parse(
    ListOrganizationAuditEventsResponseSchema,
    response.json(),
  );
}

export function nextCursor(response: { json(): unknown }): string {
  const cursor = auditBody(response).data.next_cursor;
  if (cursor === null) throw new Error('expected another audit page');
  return cursor;
}

export function expectErrorCode(
  response: { json(): unknown },
  code: string,
): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

export function event(
  overrides: Partial<OrganizationAuditEventRecord> = {},
): OrganizationAuditEventRecord {
  return {
    id: 'oae_01J00000000000000000000001',
    action: 'api_key.revoked',
    outcome: 'applied',
    actorSource: 'self_declared_operator',
    targetType: 'api_key',
    targetLabel: 'Prod backend',
    detail: { keyPrefix: 'aihub_sk_A1b2C3' },
    actorUsername: 'ada',
    requestId: 'req_01J0000000000000000000000X',
    occurredAt: new Date('2026-09-21T08:00:00.000Z'),
    ...overrides,
  };
}

export class OrganizationAuditEventHarness {
  app!: NestFastifyApplication;
  auditEvents!: jest.Mocked<OrganizationAuditEventReadPort>;
  readonly admission = new OrganizationAdmissionHarness();

  async init(): Promise<void> {
    this.auditEvents = {
      listAuditEvents: jest.fn(
        async (_input: ListOrganizationAuditEventsInput) => [] as const,
      ),
    };

    const moduleRef = await applyOrganizationAdmissionModuleOverrides(
      Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(ORGANIZATION_AUDIT_EVENT_READ)
        .useValue(this.auditEvents),
      this.admission,
    ).compile();

    this.app = await initOrganizationTestApp(moduleRef, {
      requestId: REQUEST_ID,
    });
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.admission.reset();
    jest.clearAllMocks();
    this.auditEvents.listAuditEvents.mockResolvedValue([]);
  }

  read(url = AUDIT_URL) {
    return this.app.inject({
      method: 'GET',
      url,
      headers: { authorization: 'Bearer valid.token.value' },
    });
  }

  readCall(): ListOrganizationAuditEventsInput {
    const call = this.auditEvents.listAuditEvents.mock.calls[0];
    if (call === undefined) {
      throw new Error('listAuditEvents was not called');
    }
    return call[0];
  }
}
