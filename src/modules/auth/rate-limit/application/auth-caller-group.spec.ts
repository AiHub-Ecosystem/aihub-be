import { authArgon2Prefix } from '@/modules/auth/public/caller-group';
import { authCallerGroup } from './auth-caller-group';

describe('Authentication caller group', () => {
  it.each([
    ['2001:db8:1234:5678::1', '2001:db8:1234:5678::'],
    ['2001:db8:1234:5678:ffff:ffff:ffff:ffff', '2001:db8:1234:5678::'],
    ['2001:0DB8:1234:5678:0000:0000:0000:0002', '2001:db8:1234:5678::'],
    ['2001:db8:1234:5679::1', '2001:db8:1234:5679::'],
    ['2001:db8::1', '2001:db8::'],
    ['2001:0:0:1::1', '2001:0:0:1::'],
    ['2001::abcd:1:2:3:4', '2001:0:0:abcd::'],
    ['2001:db8:0:0:1:0:0:1', '2001:db8::'],
    ['::', '::'],
    ['::1', '::'],
    ['ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'ffff:ffff:ffff:ffff::'],
    ['fe80::1234%eth0', 'fe80::'],
    ['fe80::abcd%12', 'fe80::'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['0:0:0:0:0:FFFF:C000:0201', '192.0.2.1'],
    ['::ffff:0.0.0.0', '0.0.0.0'],
    ['::ffff:ffff:ffff', '255.255.255.255'],
    ['::ffff:1:2:3', '::'],
    ['::192.0.2.1', '::'],
    ['2001:db8::ffff:192.0.2.1', '2001:db8::'],
    ['64:ff9b::192.0.2.1', '64:ff9b::'],
    ['192.0.2.1', '192.0.2.1'],
    ['192.0.2.2', '192.0.2.2'],
    ['unknown', 'unknown'],
    ['', ''],
    ['not-an-ip', 'not-an-ip'],
    ['[2001:db8::1]', '[2001:db8::1]'],
    ['2001:db8::invalid', '2001:db8::invalid'],
    ['::ffff:192.0.2.999', '::ffff:192.0.2.999'],
    ['192.0.2.1%eth0', '192.0.2.1%eth0'],
  ])('uses %s as caller group %s', (ip, expected) => {
    expect(authCallerGroup(ip)).toBe(expected);
    expect(authCallerGroup(expected)).toBe(expected);
  });
});

describe('Authentication Argon2 caller aggregate', () => {
  it.each([
    ['2001:db8:1234:5678::1', '2001:db8:1234::'],
    ['2001:0DB8:1234:5679:0000:0000:0000:0002', '2001:db8:1234::'],
    ['2001:db8:1235:5678::1', '2001:db8:1235::'],
    ['2001:0:0:1::1', '2001::'],
    ['2001::abcd:1:2:3:4', '2001::'],
    ['::1', '::'],
    ['ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', 'ffff:ffff:ffff::'],
    ['fe80::1234%eth0', 'fe80::'],
    ['fe80::abcd%12', 'fe80::'],
    ['192.0.2.1', '192.0.2.0'],
    ['192.0.2.254', '192.0.2.0'],
    ['192.0.3.1', '192.0.3.0'],
    ['::ffff:192.0.2.1', '192.0.2.0'],
    ['0:0:0:0:0:FFFF:C000:02FE', '192.0.2.0'],
    ['unknown', 'unknown'],
    ['', ''],
    ['not-an-ip', 'not-an-ip'],
    ['[2001:db8::1]', '[2001:db8::1]'],
    ['2001:db8::invalid', '2001:db8::invalid'],
    ['192.0.2.1%eth0', '192.0.2.1%eth0'],
  ])('uses %s as aggregate %s', (ip, expected) => {
    expect(authArgon2Prefix(ip)).toBe(expected);
    expect(authArgon2Prefix(expected)).toBe(expected);
  });
});
