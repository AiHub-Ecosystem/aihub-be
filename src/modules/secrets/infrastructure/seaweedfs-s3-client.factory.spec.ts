import { PassThrough, Readable } from 'node:stream';
import { setImmediate } from 'node:timers';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';

import { getMetrics } from '@/common/observability/metrics/metrics';
import { sample } from '../../../../test/support/metrics/metric-sample';
import { createSeaweedFsS3Client } from './seaweedfs-s3-client.factory';

describe('SeaweedFS S3 request metrics', () => {
  async function count(
    outcome: 'success' | 'failure' | 'cancelled',
  ): Promise<number> {
    return Number(
      (await sample('aihub_object_storage_request_duration_seconds_count', {
        operation: 'get_object',
        outcome,
      })) ?? 0,
    );
  }

  function clientRespondingWith(body?: PassThrough, secretAccessKey = 'test') {
    const client = createSeaweedFsS3Client({
      credentials: { accessKeyId: 'test', secretAccessKey },
      workload: 'request',
    });
    if (client === undefined) throw new Error('S3 client was not created');
    client.middlewareStack.addRelativeTo(
      () => async () => ({
        response: {},
        output: {
          $metadata: { httpStatusCode: 200 },
          ...(body === undefined ? {} : { Body: body }),
        },
      }),
      {
        name: 'testObjectStorageResponse',
        relation: 'after',
        toMiddleware: 'objectStorageBulkhead',
      },
    );
    return client;
  }

  it('observes GetObject only after the response body is consumed', async () => {
    const body = new PassThrough();
    const client = clientRespondingWith(body);
    const before = await count('success');

    try {
      const result = await client.send(
        new GetObjectCommand({ Bucket: 'bucket', Key: 'object' }),
      );
      const responseBody = result.Body;
      if (!(responseBody instanceof Readable)) {
        throw new Error('GetObject did not return a readable body');
      }
      expect(await count('success')).toBe(before);

      const ended = new Promise<void>((resolve) => {
        responseBody.once('end', resolve);
      });
      responseBody.resume();
      body.end('payload');
      await ended;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(await count('success')).toBe(before + 1);
    } finally {
      client.destroy();
    }
  });

  it('records a cancelled streamed response when its body closes early', async () => {
    const body = new PassThrough();
    const client = clientRespondingWith(body);
    const before = await count('cancelled');

    try {
      const result = await client.send(
        new GetObjectCommand({ Bucket: 'bucket', Key: 'object' }),
      );
      const responseBody = result.Body;
      if (!(responseBody instanceof Readable)) {
        throw new Error('GetObject did not return a readable body');
      }
      const closed = new Promise<void>((resolve) => {
        responseBody.once('close', resolve);
      });
      responseBody.destroy();
      await closed;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(await count('cancelled')).toBe(before + 1);
    } finally {
      client.destroy();
    }
  });

  it('records a failed streamed response when body consumption errors', async () => {
    const body = new PassThrough();
    const client = clientRespondingWith(body);
    const before = await count('failure');

    try {
      const result = await client.send(
        new GetObjectCommand({
          Bucket: 'bucket-exception-sentinel',
          Key: 'object-exception-sentinel',
        }),
      );
      const responseBody = result.Body;
      if (!(responseBody instanceof Readable)) {
        throw new Error('GetObject did not return a readable body');
      }
      const failed = new Promise<void>((resolve) => {
        responseBody.once('close', resolve);
      });
      responseBody.resume();
      body.destroy(new Error('synthetic stream failure'));
      await failed;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(await count('failure')).toBe(before + 1);
      const payload = await getMetrics();
      expect(payload).not.toContain('synthetic stream failure');
      expect(payload).not.toContain('bucket-exception-sentinel');
      expect(payload).not.toContain('object-exception-sentinel');
    } finally {
      client.destroy();
    }
  });

  it('observes each supported operation once with only fixed labels', async () => {
    const client = clientRespondingWith(undefined, 'metric-test-secret');
    const operations = [
      [
        'get_object',
        new GetObjectCommand({ Bucket: 'org-sentinel', Key: 'user-sentinel' }),
      ],
      [
        'put_object',
        new PutObjectCommand({
          Bucket: 'org-sentinel',
          Key: 'user-sentinel',
          Body: 'request-sentinel',
        }),
      ],
      [
        'head_object',
        new HeadObjectCommand({ Bucket: 'org-sentinel', Key: 'user-sentinel' }),
      ],
      [
        'delete_object',
        new DeleteObjectCommand({
          Bucket: 'org-sentinel',
          Key: 'user-sentinel',
        }),
      ],
    ] as const;
    const before = await Promise.all(
      operations.map(async ([operation]) =>
        Number(
          (await sample('aihub_object_storage_request_duration_seconds_count', {
            operation,
            outcome: 'success',
          })) ?? 0,
        ),
      ),
    );

    try {
      for (const [, command] of operations) await client.send(command);

      const payload = await getMetrics();
      for (const [index, [operation]] of operations.entries()) {
        expect(
          Number(
            (await sample(
              'aihub_object_storage_request_duration_seconds_count',
              {
                operation,
                outcome: 'success',
              },
            )) ?? 0,
          ),
        ).toBe((before[index] ?? 0) + 1);
      }
      expect(payload).not.toContain('org-sentinel');
      expect(payload).not.toContain('user-sentinel');
      expect(payload).not.toContain('request-sentinel');
      expect(payload).not.toContain('metric-test-secret');
      expect(
        payload
          .split('\n')
          .filter((line) =>
            line.startsWith(
              'aihub_object_storage_request_duration_seconds_count{',
            ),
          )
          .every((line) =>
            /^aihub_object_storage_request_duration_seconds_count\{operation="(?:get_object|put_object|head_object|delete_object|other)",outcome="(?:success|failure|cancelled)"\} \d+$/.test(
              line,
            ),
          ),
      ).toBe(true);
    } finally {
      client.destroy();
    }
  });
});
