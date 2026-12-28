import { isRecord } from '@/common/is-record';
import { aiSpeakingFixture } from '../fixtures/json-fixtures';

export function currentSpeakingV2Fixture(
  name: string,
): Record<string, unknown> {
  const body = aiSpeakingFixture(name);
  const data = body['data'];
  if (!isRecord(data)) throw new Error(`Fixture ${name} has no data object`);
  data['error_priority'] = [];
  return body;
}

/** The captured result with its redacted resource ID set to `id`. */
export function resultWithId(
  name: string,
  idField: 'response_id' | 'part_result_id' | 'test_id',
  id: unknown,
): Record<string, unknown> {
  const body = currentSpeakingV2Fixture(name);
  const meta = isRecord(body['data']) ? body['data']['meta'] : undefined;
  if (!isRecord(meta)) throw new Error(`Fixture ${name} has no meta object`);
  meta[idField] = id;
  return body;
}
