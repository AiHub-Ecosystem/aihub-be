import { UserAccessVerificationAdmission } from './user-access-verification-admission';

const LIMITS = {
  attemptsPerCallerGroup: 3,
  windowMs: 60_000,
  maxInFlight: 10,
  maxCallerGroups: 100,
} as const;

function admitted(
  admission: UserAccessVerificationAdmission,
  callerGroup: string,
) {
  const decision = admission.admit(callerGroup);
  if (!decision.admitted) {
    throw new Error(`expected admission, got ${decision.reason}`);
  }
  return decision.ticket;
}

describe('UserAccessVerificationAdmission', () => {
  it('refuses a caller group whose unaccepted attempts filled the window, with the wait left', () => {
    let now = 1_000;
    const admission = new UserAccessVerificationAdmission(LIMITS, () => now);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      admitted(admission, '203.0.113.7').verificationFinished();
    }
    now += 15_000;

    expect(admission.admit('203.0.113.7')).toEqual({
      admitted: false,
      reason: 'caller_budget',
      retryAfterMs: 45_000,
    });
    expect(admission.admit('198.51.100.9').admitted).toBe(true);
  });

  it('does not charge an accepted credential, so valid traffic behind one address keeps its budget', () => {
    const admission = new UserAccessVerificationAdmission(LIMITS, () => 1_000);

    for (let request = 0; request < 50; request += 1) {
      const ticket = admitted(admission, '192.0.2.10');
      ticket.verificationFinished();
      ticket.accepted();
      ticket.accepted();
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      admitted(admission, '192.0.2.10').verificationFinished();
    }
    expect(admission.admit('192.0.2.10')).toMatchObject({
      admitted: false,
      reason: 'caller_budget',
    });
  });

  it('caps verifications in flight across caller groups and frees a slot once per ticket', () => {
    const admission = new UserAccessVerificationAdmission(
      { ...LIMITS, maxInFlight: 2 },
      () => 1_000,
    );
    const first = admitted(admission, '192.0.2.1');
    admitted(admission, '192.0.2.2');

    expect(admission.admit('192.0.2.3')).toEqual({
      admitted: false,
      reason: 'capacity',
    });

    first.verificationFinished();
    first.verificationFinished();
    admitted(admission, '192.0.2.3');
    expect(admission.admit('192.0.2.4').admitted).toBe(false);
  });

  it('does not spend a caller unit on an attempt refused for capacity', () => {
    const admission = new UserAccessVerificationAdmission(
      { ...LIMITS, maxInFlight: 1 },
      () => 1_000,
    );
    const holder = admitted(admission, '192.0.2.1');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      admission.admit('192.0.2.9');
    }
    holder.verificationFinished();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      admitted(admission, '192.0.2.9').verificationFinished();
    }
    expect(admission.admit('192.0.2.9')).toMatchObject({
      reason: 'caller_budget',
    });
  });

  it('tracks at most maxCallerGroups groups, forgetting the oldest first', () => {
    const admission = new UserAccessVerificationAdmission(
      { ...LIMITS, attemptsPerCallerGroup: 1, maxCallerGroups: 2 },
      () => 1_000,
    );
    for (const group of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) {
      admitted(admission, group).verificationFinished();
    }

    expect(admission.admit('192.0.2.3').admitted).toBe(false);
    expect(admission.admit('192.0.2.2').admitted).toBe(false);
    expect(admission.admit('192.0.2.1').admitted).toBe(true);
  });

  it('does not let an acceptance from a closed window refund the next one', () => {
    let now = 1_000;
    const admission = new UserAccessVerificationAdmission(LIMITS, () => now);
    const late = admitted(admission, '192.0.2.10');
    late.verificationFinished();
    now += 60_000;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      admitted(admission, '192.0.2.10').verificationFinished();
    }
    late.accepted();

    expect(admission.admit('192.0.2.10')).toMatchObject({
      admitted: false,
      retryAfterMs: 60_000,
    });
  });

  it('shares no state between instances, so a restart or another process starts with a fresh window', () => {
    const before = new UserAccessVerificationAdmission(LIMITS, () => 1_000);
    for (
      let attempt = 0;
      attempt < LIMITS.attemptsPerCallerGroup;
      attempt += 1
    ) {
      admitted(before, '192.0.2.1').verificationFinished();
    }
    expect(before.admit('192.0.2.1').admitted).toBe(false);

    const after = new UserAccessVerificationAdmission(LIMITS, () => 1_000);

    expect(after.admit('192.0.2.1').admitted).toBe(true);
  });
});
