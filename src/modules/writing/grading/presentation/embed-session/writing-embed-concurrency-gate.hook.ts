import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import { createErrorEnvelope } from '@/common/errors/error-envelope';
import { outageRetryAfterMs } from '@/common/errors/retry-jitter';
import {
  type RequestLifecycleState,
  getRequestLifecycle,
} from '@/common/http/hooks/request-lifecycle.hook';
import { markRequestAdmission } from '@/common/http/hooks/request-timing.hook';
import { recordRequestFailure } from '@/common/http/request-failure.recorder';
import { requestPathname } from '@/common/http/request-path';
import { createClientDisconnectSignal } from '@/common/http/runtime/client-disconnect-signal';
import { isRequestId } from '@/common/request-context/request-id';
import {
  type WritingEmbedConcurrencyGate,
  type WritingEmbedGatePermit,
  clearWritingEmbedPermitRelease,
  releaseWritingEmbedPermit,
  setWritingEmbedPermitRelease,
  writingEmbedGateOverloadedError,
} from './writing-embed-concurrency-gate';

import {
  WRITING_EMBED_ENTRY_PATH,
  WRITING_EMBED_WILDCARD_PATH,
  writingEmbedBundleKeyFromPath,
} from '@/modules/writing/grading/presentation/origins/writing-embed.controller';

function isGatedByOnRequest(request: FastifyRequest): boolean {
  const routeUrl = request.routeOptions.url;
  if (routeUrl === undefined) return false;
  const method = request.method === 'HEAD' ? 'GET' : request.method;
  if (method === 'GET' && routeUrl === WRITING_EMBED_ENTRY_PATH) return true;
  if (method === 'GET' && routeUrl === WRITING_EMBED_WILDCARD_PATH) {
    return (
      writingEmbedBundleKeyFromPath(
        requestPathname({ url: request.raw.url ?? request.url }),
      ) === undefined
    );
  }
  return (
    (method === 'GET' &&
      (routeUrl === WRITING_EMBED_SESSION_ROUTES.exercise.path ||
        routeUrl === WRITING_EMBED_SESSION_ROUTES.questionImage.path)) ||
    (method === 'POST' &&
      (routeUrl === WRITING_EMBED_SESSION_ROUTES.attempts.path ||
        routeUrl === WRITING_EMBED_SESSION_ROUTES.grades.path))
  );
}
function isResponseClosed(reply: FastifyReply): boolean {
  return reply.raw.destroyed || reply.raw.writableEnded;
}

function attachPermit(
  request: FastifyRequest,
  reply: FastifyReply,
  permit: WritingEmbedGatePermit,
  lifecycle: RequestLifecycleState | undefined,
): void {
  const rawRequest = request.raw;
  const disconnect =
    lifecycle === undefined
      ? createClientDisconnectSignal(rawRequest)
      : undefined;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearWritingEmbedPermitRelease(rawRequest);
    reply.raw.off('close', release);
    lifecycle?.signal.removeEventListener('abort', release);
    disconnect?.signal.removeEventListener('abort', release);
    disconnect?.dispose();
    permit.release();
  };
  setWritingEmbedPermitRelease(rawRequest, release);
  reply.raw.once('close', release);
  lifecycle?.signal.addEventListener('abort', release, { once: true });
  disconnect?.signal.addEventListener('abort', release, { once: true });
  if (
    lifecycle?.signal.aborted === true ||
    disconnect?.signal.aborted === true ||
    isResponseClosed(reply)
  ) {
    release();
  }
}

function sendOverloaded(request: FastifyRequest, reply: FastifyReply): void {
  if (isResponseClosed(reply)) {
    reply.hijack();
    return;
  }
  const error = writingEmbedGateOverloadedError(outageRetryAfterMs());
  const retryAfterMs = error.retryAfterMs ?? 1_000;
  markRequestAdmission(request.raw);
  recordRequestFailure(request, 'SERVICE_OVERLOADED', { localRefusal: true });
  reply
    .code(503)
    .header('Retry-After', String(Math.ceil(retryAfterMs / 1_000)))
    .send(
      createErrorEnvelope({
        code: 'SERVICE_OVERLOADED',
        message: error.message,
        requestId: isRequestId(request.id) ? request.id : 'unknown',
        retryable: true,
        retryAfterMs,
      }),
    );
}

/**
 * Acquires one `/embed/` gate place before body parsing, session guards, and
 * controller DB reads. The grade guard releases its place before the handler
 * calls the AI Service.
 */
export function registerWritingEmbedConcurrencyGate(
  instance: Pick<FastifyInstance, 'addHook'>,
  gate: WritingEmbedConcurrencyGate,
): void {
  instance.addHook('onRequest', (request, reply, done) => {
    if (!isGatedByOnRequest(request)) {
      done();
      return;
    }
    if (gate.isDraining()) {
      sendOverloaded(request, reply);
      return;
    }
    const lifecycle = getRequestLifecycle(request.raw);
    const immediate = gate.tryAcquire();
    if (immediate !== undefined) {
      attachPermit(request, reply, immediate, lifecycle);
      done();
      return;
    }

    const disconnect = createClientDisconnectSignal(request.raw);
    let clientDisconnected = disconnect.signal.aborted;
    const onDisconnect = (): void => {
      clientDisconnected = true;
    };
    disconnect.signal.addEventListener('abort', onDisconnect, { once: true });
    const waitSignal = lifecycle?.signal ?? disconnect.signal;
    const cleanupWait = (): void => {
      disconnect.signal.removeEventListener('abort', onDisconnect);
      disconnect.dispose();
    };

    void gate
      .acquire(waitSignal)
      .then((permit) => {
        const disconnected = clientDisconnected || disconnect.signal.aborted;
        cleanupWait();
        if (disconnected || isResponseClosed(reply)) {
          permit.release();
          reply.hijack();
          return false;
        }
        attachPermit(request, reply, permit, lifecycle);
        return true;
      })
      .then(
        (admitted) => {
          if (admitted) {
            // Fastify's onRequest callback is intentionally resumed after the permit is attached.
            // oxlint-disable-next-line promise/no-callback-in-promise
            done();
          }
          return admitted;
        },
        () => {
          const disconnected = clientDisconnected || disconnect.signal.aborted;
          cleanupWait();
          if (disconnected || isResponseClosed(reply)) {
            reply.hijack();
            return false;
          }
          sendOverloaded(request, reply);
          return false;
        },
      );
  });

  // Three parameters so Fastify advances the onResponse chain to completion logging.
  instance.addHook('onResponse', (request, _reply, done) => {
    releaseWritingEmbedPermit(request.raw);
    done();
  });

  instance.addHook('onRequestAbort', (request, done) => {
    releaseWritingEmbedPermit(request.raw);
    done();
  });

  instance.addHook('onSend', (request, _reply, payload, done) => {
    // Release when the handler has produced its response, before a slow client
    // finishes reading the bytes from the socket.
    releaseWritingEmbedPermit(request.raw);
    done(null, payload);
  });

  instance.addHook('preClose', async () => {
    gate.rejectQueued();
  });
}
