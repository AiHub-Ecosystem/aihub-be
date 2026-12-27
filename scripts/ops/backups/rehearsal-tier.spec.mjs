import assert from 'node:assert/strict';
import test from 'node:test';

import { selectRehearsalTier } from './rehearsal-tier.mjs';

void test('rotates hourly -> daily -> monthly -> random-daily across a year boundary', () => {
  assert.equal(selectRehearsalTier({ now: '2026-12-28T03:37:00Z' }), 'hourly');
  assert.equal(selectRehearsalTier({ now: '2027-01-03T23:59:59Z' }), 'hourly');
  assert.equal(selectRehearsalTier({ now: '2027-01-04T03:37:00Z' }), 'daily');
  assert.equal(selectRehearsalTier({ now: '2027-01-11T03:37:00Z' }), 'monthly');
  assert.equal(
    selectRehearsalTier({ now: '2027-01-18T03:37:00Z' }),
    'random-daily',
  );
  assert.equal(selectRehearsalTier({ now: '2027-01-25T03:37:00Z' }), 'hourly');
});

void test('wraps consistently for dates before the anchor Monday', () => {
  assert.equal(
    selectRehearsalTier({ now: '2026-12-21T03:37:00Z' }),
    'random-daily',
  );
  assert.equal(selectRehearsalTier({ now: '2026-12-14T03:37:00Z' }), 'monthly');
});

void test('returns an explicit valid tier without consulting the rotation', () => {
  assert.equal(
    selectRehearsalTier({ now: '2026-12-28T03:37:00Z', tier: 'monthly' }),
    'monthly',
  );
  assert.equal(
    selectRehearsalTier({ now: '2026-12-28T03:37:00Z', tier: 'random-daily' }),
    'random-daily',
  );
});

void test('rejects unknown tiers and invalid timestamps', () => {
  assert.throws(
    () => selectRehearsalTier({ tier: 'quarterly' }),
    /Invalid rehearsal tier/,
  );
  assert.throws(
    () => selectRehearsalTier({ now: 'not-a-date' }),
    /Invalid timestamp/,
  );
});
