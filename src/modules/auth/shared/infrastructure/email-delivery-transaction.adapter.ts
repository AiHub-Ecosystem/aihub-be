import {
  type EmailDeliveryTransaction,
  emailDeliveryTransactionBrand,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { AuthTransactionClient } from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';

export class EmailDeliveryTransactionAdapter
  implements EmailDeliveryTransaction
{
  readonly [emailDeliveryTransactionBrand] = undefined as never;

  constructor(public readonly client: AuthTransactionClient) {}
}
