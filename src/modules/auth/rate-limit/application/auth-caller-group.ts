import { isIP } from 'node:net';

/** ADR-0203 groups only rate-limit keys; other uses retain the original IP. */
export function authCallerGroup(ip: string): string {
  if (isIP(ip) !== 6) return ip;

  // WHATWG URL parsing canonicalizes IPv6, including embedded IPv4, to hex.
  const address = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped !== null) {
    return mapped
      .slice(1)
      .flatMap((part) => {
        const word = Number.parseInt(part, 16);
        return [word >>> 8, word & 255];
      })
      .join('.');
  }

  const [head = '', tail] = address.split('::');
  const words = head.split(':').filter(Boolean);
  if (tail !== undefined) {
    const suffix = tail.split(':').filter(Boolean);
    words.push(
      ...Array<string>(8 - words.length - suffix.length).fill('0'),
      ...suffix,
    );
  }
  return new URL(`http://[${words.slice(0, 4).join(':')}::]`).hostname.slice(
    1,
    -1,
  );
}

export function authArgon2Prefix(ip: string): string {
  const callerGroup = authCallerGroup(ip);
  if (isIP(callerGroup) === 4) {
    return `${callerGroup.split('.').slice(0, 3).join('.')}.0`;
  }
  if (isIP(callerGroup) !== 6) return callerGroup;

  const head = callerGroup.split('::')[0] ?? '';
  return new URL(
    `http://[${head.split(':').slice(0, 3).join(':')}::]`,
  ).hostname.slice(1, -1);
}
