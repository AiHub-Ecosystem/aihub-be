import { ResponseMetaSchema } from '@/contracts/response-meta';
import { type Static, Type } from '@sinclair/typebox';

const EnvironmentSchema = Type.Union([
  Type.Literal('production'),
  Type.Literal('sandbox'),
]);

export const WritingEmbedOriginConfigurationSchema = Type.Object(
  {
    environment: EnvironmentSchema,
    embed_id: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    origins: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const ProductionWritingEmbedOriginConfigurationSchema = Type.Object(
  {
    environment: Type.Literal('production'),
    embed_id: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    origins: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

const SandboxWritingEmbedOriginConfigurationSchema = Type.Object(
  {
    environment: Type.Literal('sandbox'),
    embed_id: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    origins: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);

export const ListWritingEmbedOriginsResponseSchema = Type.Object(
  {
    data: Type.Object(
      {
        origin_limit: Type.Literal(20),
        configurations: Type.Array(
          Type.Union([
            ProductionWritingEmbedOriginConfigurationSchema,
            SandboxWritingEmbedOriginConfigurationSchema,
          ]),
          { minItems: 2, maxItems: 2 },
        ),
      },
      { additionalProperties: false },
    ),
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export const AddWritingEmbedOriginRequestSchema = Type.Object(
  {
    environment: EnvironmentSchema,
    origin: Type.String({ minLength: 1, maxLength: 2048 }),
  },
  { additionalProperties: false },
);

export const WritingEmbedOriginQuerySchema = Type.Object(
  {
    environment: EnvironmentSchema,
    origin: Type.String({ minLength: 1, maxLength: 2048 }),
  },
  { additionalProperties: false },
);

export const WritingEmbedOriginResponseSchema = Type.Object(
  {
    data: WritingEmbedOriginConfigurationSchema,
    meta: ResponseMetaSchema,
  },
  { additionalProperties: false },
);

export type WritingEmbedOriginConfiguration = Static<
  typeof WritingEmbedOriginConfigurationSchema
>;
export type ListWritingEmbedOriginsResponse = Static<
  typeof ListWritingEmbedOriginsResponseSchema
>;
export type WritingEmbedOriginResponse = Static<
  typeof WritingEmbedOriginResponseSchema
>;
