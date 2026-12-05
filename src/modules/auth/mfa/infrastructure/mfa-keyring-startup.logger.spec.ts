import { AUTH_MFA_CIPHER } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { AuthMfaCipher } from './auth-mfa-secret.cipher';
import { MfaKeyringStartupLogger } from './mfa-keyring-startup.logger';

it('reports current and loaded key IDs at startup without querying factors or disclosing key material', async () => {
  const key = Buffer.alloc(32, 11).toString('base64');
  const info = jest.fn();
  const moduleRef = await Test.createTestingModule({
    providers: [
      MfaKeyringStartupLogger,
      {
        provide: AUTH_MFA_CIPHER,
        useValue: new AuthMfaCipher({
          currentKeyId: 'current',
          keys: { previous: key, current: key },
        }),
      },
      {
        provide: PinoLogger,
        useValue: { logger: { child: () => ({ info }) } },
      },
    ],
  }).compile();
  await moduleRef.init();
  expect(info).toHaveBeenCalledWith(
    {
      event: 'mfa_keyring_loaded',
      current_key_id: 'current',
      loaded_key_ids: ['previous', 'current'],
    },
    'mfa_keyring_loaded',
  );
  expect(JSON.stringify(info.mock.calls)).not.toContain(key);
  await moduleRef.close();
});
