import type { RawRowCodecs } from '@/modules/persistence/persistence.module';

const RAW_CODEC_BY_SQL_TYPE = {
  text: 'pg/text@1',
  integer: 'pg/int4@1',
  bigint: 'pg/int8@1',
  'timestamp with time zone': 'pg/timestamptz-date@1',
  jsonb: 'pg/jsonb@1',
  uuid: 'pg/uuid@1',
} as const;

type RestoreSqlType = keyof typeof RAW_CODEC_BY_SQL_TYPE;
type RawCodec = RawRowCodecs[string];

export function rawValue(sql: RestoreSqlType): RawCodec {
  return RAW_CODEC_BY_SQL_TYPE[sql];
}

export function nullableRawValue(sql: RestoreSqlType): RawCodec {
  return { codecId: RAW_CODEC_BY_SQL_TYPE[sql], nullable: true };
}
