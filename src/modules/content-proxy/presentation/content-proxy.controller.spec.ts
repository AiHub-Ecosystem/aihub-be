import type { FastifyRequest } from 'fastify';

import type { FetchLegacyContentPort } from '@/modules/content-proxy/application/legacy-content.port';
import { ContentProxyController } from './content-proxy.controller';

const REQ_ID = 'req_01J00000000000000000000000';

describe('ContentProxyController /v2', () => {
  function createSubject() {
    const fetchWritingTask1Templates = jest.fn().mockResolvedValue({
      data: { templates: [], next_cursor: null },
      meta: { request_id: REQ_ID },
    });
    const fetchWritingTask2Templates = jest.fn().mockResolvedValue({
      data: { templates: [], next_cursor: null },
      meta: { request_id: REQ_ID },
    });
    const fetchSpeakingLibrary = jest.fn().mockResolvedValue({
      data: { topics: [], next_cursor: null },
      meta: { request_id: REQ_ID },
    });
    const fetchListeningTests = jest.fn().mockResolvedValue({
      data: { tests: [], next_cursor: null },
      meta: { request_id: REQ_ID },
    });
    const fetchReadingTests = jest.fn().mockResolvedValue({
      data: { tests: [], next_cursor: null },
      meta: { request_id: REQ_ID },
    });

    const client: FetchLegacyContentPort = {
      fetchWritingTask1Templates,
      fetchWritingTask2Templates,
      fetchSpeakingLibrary,
      fetchListeningTests,
      fetchReadingTests,
      fetchListeningTest: jest.fn(),
      fetchReadingTest: jest.fn(),
    };

    return {
      controller: new ContentProxyController(client),
      fetchWritingTask1Templates,
      fetchWritingTask2Templates,
      fetchSpeakingLibrary,
      fetchListeningTests,
      fetchReadingTests,
    };
  }

  describe('getWritingTask1Templates', () => {
    it('calls client with only request id when query is empty', async () => {
      const { controller, fetchWritingTask1Templates } = createSubject();
      const request = {
        id: REQ_ID,
        query: {},
      } as unknown as FastifyRequest;

      await controller.getWritingTask1Templates(request);
      expect(fetchWritingTask1Templates.mock.calls).toEqual([
        [REQ_ID, expect.any(AbortSignal)],
      ]);
    });

    it.each([
      { limit: '500' },
      { cursor: 'not-base64-json' },
      { limit: '500', cursor: 'anything-non-empty' },
    ])('accepts and ignores valid query %j', async (query) => {
      const { controller, fetchWritingTask1Templates } = createSubject();
      const request = {
        id: REQ_ID,
        query,
      } as unknown as FastifyRequest;

      await controller.getWritingTask1Templates(request);
      expect(fetchWritingTask1Templates.mock.calls).toEqual([
        [REQ_ID, expect.any(AbortSignal)],
      ]);
    });

    it.each([
      ['non-numeric limit', { limit: 'abc' }],
      ['zero limit', { limit: '0' }],
      ['negative limit', { limit: '-1' }],
      ['decimal limit', { limit: '1.5' }],
      ['empty cursor', { cursor: '' }],
      ['undeclared parameter', { undeclared: 'true' }],
    ])('rejects %s without calling upstream', async (_label, query) => {
      const { controller, fetchWritingTask1Templates } = createSubject();
      const request = {
        id: REQ_ID,
        query,
      } as unknown as FastifyRequest;

      await expect(
        controller.getWritingTask1Templates(request),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(fetchWritingTask1Templates.mock.calls).toHaveLength(0);
    });
  });

  describe('getWritingTask2Templates', () => {
    it('calls client with request id and ignores limit and cursor', async () => {
      const { controller, fetchWritingTask2Templates } = createSubject();
      const request = {
        id: REQ_ID,
        query: { limit: '500', cursor: 'ignored' },
      } as unknown as FastifyRequest;

      await controller.getWritingTask2Templates(request);
      expect(fetchWritingTask2Templates.mock.calls).toEqual([
        [REQ_ID, expect.any(AbortSignal)],
      ]);
    });
  });

  describe('getSpeakingLibrary', () => {
    it('calls client with request id and ignores limit and cursor', async () => {
      const { controller, fetchSpeakingLibrary } = createSubject();
      const request = {
        id: REQ_ID,
        query: { limit: '500', cursor: 'ignored' },
      } as unknown as FastifyRequest;

      await controller.getSpeakingLibrary(request);
      expect(fetchSpeakingLibrary.mock.calls).toEqual([
        [REQ_ID, expect.any(AbortSignal)],
      ]);
    });
  });

  describe('getListeningTests', () => {
    it('calls client with request id and ignores limit and cursor', async () => {
      const { controller, fetchListeningTests } = createSubject();
      const request = {
        id: REQ_ID,
        query: { limit: '500', cursor: 'ignored' },
      } as unknown as FastifyRequest;

      await controller.getListeningTests(request);
      expect(fetchListeningTests.mock.calls).toEqual([
        [REQ_ID, expect.any(AbortSignal)],
      ]);
    });
  });

  describe('getReadingTests', () => {
    it('calls client with request id and ignores limit and cursor', async () => {
      const { controller, fetchReadingTests } = createSubject();
      const request = {
        id: REQ_ID,
        query: { limit: '500', cursor: 'ignored' },
      } as unknown as FastifyRequest;

      await controller.getReadingTests(request);
      expect(fetchReadingTests.mock.calls).toEqual([
        [REQ_ID, expect.any(AbortSignal)],
      ]);
    });
  });
});
