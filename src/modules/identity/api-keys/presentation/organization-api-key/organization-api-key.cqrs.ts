import { Inject } from '@nestjs/common';
import {
  Command,
  CommandHandler,
  type ICommandHandler,
  type IQueryHandler,
  Query,
  QueryHandler,
} from '@nestjs/cqrs';

import {
  type CreateOrganizationApiKeyInput,
  type CreatedOrganizationApiKey,
} from '@/modules/identity/api-keys/application/manage/create-organization-api-key';
import {
  CREATE_ORGANIZATION_API_KEY,
  type CreateOrganizationApiKeyPort,
} from '@/modules/identity/api-keys/application/manage/create-organization-api-key.port';
import type {
  ListOrganizationApiKeysCommand as ListOrganizationApiKeysInput,
  OrganizationApiKeyPage,
} from '@/modules/identity/api-keys/application/manage/list-organization-api-keys';
import {
  LIST_ORGANIZATION_API_KEYS,
  type ListOrganizationApiKeysPort,
} from '@/modules/identity/api-keys/application/manage/list-organization-api-keys.port';
import type { RevokeOrganizationApiKeyCommand as RevokeOrganizationApiKeyInput } from '@/modules/identity/api-keys/application/manage/revoke-organization-api-key';
import {
  REVOKE_ORGANIZATION_API_KEY,
  type RevokeOrganizationApiKeyPort,
} from '@/modules/identity/api-keys/application/manage/revoke-organization-api-key.port';
import {
  type RotateOrganizationApiKeyInput,
  type RotatedOrganizationApiKey,
} from '@/modules/identity/api-keys/application/manage/rotate-organization-api-key';
import {
  ROTATE_ORGANIZATION_API_KEY,
  type RotateOrganizationApiKeyPort,
} from '@/modules/identity/api-keys/application/manage/rotate-organization-api-key.port';
import { type OrganizationApiKeyView } from '@/modules/identity/api-keys/application/organization-api-key-view';

export class AuthorizeCreateOrganizationApiKeyCommand extends Command<void> {
  constructor(readonly input: CreateOrganizationApiKeyInput) {
    super();
  }
}

@CommandHandler(AuthorizeCreateOrganizationApiKeyCommand)
export class AuthorizeCreateOrganizationApiKeyHandler
  implements ICommandHandler<AuthorizeCreateOrganizationApiKeyCommand>
{
  constructor(
    @Inject(CREATE_ORGANIZATION_API_KEY)
    private readonly useCase: CreateOrganizationApiKeyPort,
  ) {}

  async execute(
    command: AuthorizeCreateOrganizationApiKeyCommand,
  ): Promise<void> {
    await this.useCase.authorize(command.input);
  }
}

export class CreateOrganizationApiKeyCommand extends Command<CreatedOrganizationApiKey> {
  constructor(readonly input: CreateOrganizationApiKeyInput) {
    super();
  }
}

@CommandHandler(CreateOrganizationApiKeyCommand)
export class CreateOrganizationApiKeyHandler
  implements ICommandHandler<CreateOrganizationApiKeyCommand>
{
  constructor(
    @Inject(CREATE_ORGANIZATION_API_KEY)
    private readonly useCase: CreateOrganizationApiKeyPort,
  ) {}

  async execute(
    command: CreateOrganizationApiKeyCommand,
  ): Promise<CreatedOrganizationApiKey> {
    return this.useCase.create(command.input);
  }
}

export class AuthorizeRotateOrganizationApiKeyCommand extends Command<void> {
  constructor(readonly input: RotateOrganizationApiKeyInput) {
    super();
  }
}

@CommandHandler(AuthorizeRotateOrganizationApiKeyCommand)
export class AuthorizeRotateOrganizationApiKeyHandler
  implements ICommandHandler<AuthorizeRotateOrganizationApiKeyCommand>
{
  constructor(
    @Inject(ROTATE_ORGANIZATION_API_KEY)
    private readonly useCase: RotateOrganizationApiKeyPort,
  ) {}

  async execute(
    command: AuthorizeRotateOrganizationApiKeyCommand,
  ): Promise<void> {
    await this.useCase.authorize(command.input);
  }
}

export class RotateOrganizationApiKeyCommand extends Command<RotatedOrganizationApiKey> {
  constructor(readonly input: RotateOrganizationApiKeyInput) {
    super();
  }
}

@CommandHandler(RotateOrganizationApiKeyCommand)
export class RotateOrganizationApiKeyHandler
  implements ICommandHandler<RotateOrganizationApiKeyCommand>
{
  constructor(
    @Inject(ROTATE_ORGANIZATION_API_KEY)
    private readonly useCase: RotateOrganizationApiKeyPort,
  ) {}

  async execute(
    command: RotateOrganizationApiKeyCommand,
  ): Promise<RotatedOrganizationApiKey> {
    return this.useCase.rotate(command.input);
  }
}

export class RevokeOrganizationApiKeyCommand extends Command<OrganizationApiKeyView> {
  constructor(readonly input: RevokeOrganizationApiKeyInput) {
    super();
  }
}

@CommandHandler(RevokeOrganizationApiKeyCommand)
export class RevokeOrganizationApiKeyHandler
  implements ICommandHandler<RevokeOrganizationApiKeyCommand>
{
  constructor(
    @Inject(REVOKE_ORGANIZATION_API_KEY)
    private readonly useCase: RevokeOrganizationApiKeyPort,
  ) {}

  async execute(
    command: RevokeOrganizationApiKeyCommand,
  ): Promise<OrganizationApiKeyView> {
    return this.useCase.revoke(command.input);
  }
}

export class ListOrganizationApiKeysQuery extends Query<OrganizationApiKeyPage> {
  constructor(readonly input: ListOrganizationApiKeysInput) {
    super();
  }
}

@QueryHandler(ListOrganizationApiKeysQuery)
export class ListOrganizationApiKeysHandler
  implements IQueryHandler<ListOrganizationApiKeysQuery>
{
  constructor(
    @Inject(LIST_ORGANIZATION_API_KEYS)
    private readonly useCase: ListOrganizationApiKeysPort,
  ) {}

  async execute(
    query: ListOrganizationApiKeysQuery,
  ): Promise<OrganizationApiKeyPage> {
    return this.useCase.list(query.input);
  }
}
