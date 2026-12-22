import { S3Client } from '@aws-sdk/client-s3';

import { routeS3TransportToLocalStore } from './route-s3-transport';

// The helper points a real S3 client at a local store, and the buckets carry
// deployed names: a non-loopback target could write or delete real objects,
// so it is refused before any request is sent.
describe('routeS3TransportToLocalStore', () => {
  const client = () =>
    new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'access', secretAccessKey: 'secret' },
    });

  it.each([
    { host: 's3.wispace.app', port: 8333, message: /must be loopback/ },
    { host: '10.0.0.5', port: 8333, message: /must be loopback/ },
    { host: '127.0.0.1', port: 0, message: /needs a port/ },
  ])(
    'refuses a target that is not loopback on a real port: $host:$port',
    ({ message, ...target }) => {
      const s3 = client();
      try {
        expect(() => routeS3TransportToLocalStore(s3, target)).toThrow(message);
      } finally {
        s3.destroy();
      }
    },
  );

  it.each(['127.0.0.1', 'localhost', '::1'])(
    'accepts a loopback target: %s',
    (host) => {
      const s3 = client();
      try {
        expect(() =>
          routeS3TransportToLocalStore(s3, { host, port: 8333 }),
        ).not.toThrow();
      } finally {
        s3.destroy();
      }
    },
  );
});
