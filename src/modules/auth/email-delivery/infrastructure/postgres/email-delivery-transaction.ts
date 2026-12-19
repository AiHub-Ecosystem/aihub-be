import { internalError } from '@/common/errors/app-error';
import {
  type EmailDeliveryTransaction,
  emailDeliveryTransactionBrand,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { AuthSqlClient } from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';

const clients = new WeakMap<EmailDeliveryTransaction, AuthSqlClient>();

export function createEmailDeliveryTransaction(
  client: AuthSqlClient,
): EmailDeliveryTransaction {
  const transaction: EmailDeliveryTransaction = {
    [emailDeliveryTransactionBrand]: true,
  };
  clients.set(transaction, client);
  return transaction;
}

export function emailDeliveryTransactionClient(
  transaction: EmailDeliveryTransaction,
): AuthSqlClient {
  const client = clients.get(transaction);
  if (client === undefined) {
    throw internalError('Email delivery transaction is unavailable');
  }
  return client;
}
