import 'dotenv/config';
import {
  postgres16,
  defineConfig as postgresConfig,
  postgresDriver,
} from '@prisma/orm-postgres/config';
import { definePrismaConfig } from 'prisma/config';

const connection = process.env['DATABASE_URL'];

export default definePrismaConfig({
  orm: postgresConfig({
    ...(connection === undefined ? {} : { db: { connection } }),
    contract: {
      path: 'prisma/schema.prisma',
      requiredCapabilities: [...postgres16, ...postgresDriver],
    },
    output: 'dist/generated/prisma',
  }),
});
