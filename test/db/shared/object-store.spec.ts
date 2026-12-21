import { routeS3TransportToLocalStore } from '../../support/s3/route-s3-transport';
import { objectStoreClientAt } from './object-store';

// The object-store helper points the real S3 client at a local store, and the
// buckets carry deployed names: a non-loopback target could write or delete
// real objects, so it is refused before any request.
describe('object store test helper', () => {
  it.each([
    { host: 's3.wispace.app', port: 8333, message: /must be loopback/ },
    { host: '10.0.0.5', port: 8333, message: /must be loopback/ },
    { host: '127.0.0.1', port: 0, message: /needs a port/ },
  ])(
    'refuses a target that is not loopback on a real port: $host:$port',
    ({ message, ...target }) => {
      const client = objectStoreClientAt({ host: '127.0.0.1', port: 1 });
      try {
        expect(() => routeS3TransportToLocalStore(client, target)).toThrow(
          message,
        );
      } finally {
        client.destroy();
      }
    },
  );

  it.each(['127.0.0.1', 'localhost', '::1'])(
    'accepts a loopback target: %s',
    (host) => {
      const client = objectStoreClientAt({ host: '127.0.0.1', port: 1 });
      try {
        expect(() =>
          routeS3TransportToLocalStore(client, { host, port: 8333 }),
        ).not.toThrow();
      } finally {
        client.destroy();
      }
    },
  );
});
