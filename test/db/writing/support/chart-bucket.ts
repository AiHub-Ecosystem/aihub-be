import type { WritingChartUploadStoragePort } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';

export const CHART_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC',
  'base64',
);
export const BUCKET = 'aihub-writing-charts';

/** An in-memory object store the Writing chart service publishes to. */
export class ChartBucket {
  readonly published = new Set<string>();
  /** Private staging keys; a spec adds the one a customer upload would write. */
  readonly staged = new Set<string>();
  publishes = 0;
  /** Writes the object, then loses the acknowledgement. */
  loseNextAck = false;
  /** Keys whose deletion fails, like a store that refuses or times out. */
  readonly failingDeletes = new Set<string>();
  /** Holds the next public write until released. */
  gate: Promise<void> | undefined;
  /**
   * Models an origin write whose client promise rejects while the write is
   * still pending: the object appears only when this resolves, after the
   * caller already saw the rejection (audit v29, #1206).
   */
  holdOriginWrite: Promise<void> | undefined;
  rejectClientWrite = false;
  originWriteSettled: Promise<void> = Promise.resolve();
  private reportPublishStarted: (() => void) | undefined;
  readonly publishStarted = new Promise<void>((resolve) => {
    this.reportPublishStarted = resolve;
  });

  storage(): WritingChartUploadStoragePort {
    return {
      createUploadUrl: async () => ({
        url: 'https://storage.test/upload',
        fields: {},
        expiresAt: new Date(Date.now() + 300_000),
      }),
      inspectObject: async () => ({
        contentType: 'image/png',
        byteSize: CHART_PNG.length,
        bytes: new Uint8Array(CHART_PNG),
      }),
      publishObject: async (input) => {
        this.reportPublishStarted?.();
        await this.gate;
        if (this.holdOriginWrite !== undefined) {
          const origin = this.holdOriginWrite;
          this.originWriteSettled = origin.then(() => {
            this.publishes += 1;
            this.published.add(input.publishedKey);
            return undefined;
          });
          if (this.rejectClientWrite) {
            throw new Error('connection reset after the write');
          }
          await origin;
          return;
        }
        this.publishes += 1;
        this.published.add(input.publishedKey);
        if (this.loseNextAck) {
          this.loseNextAck = false;
          throw new Error('connection reset after the write');
        }
      },
      promoteObject: async (input) => {
        if (this.published.has(input.sourceKey)) {
          this.published.add(input.publishedKey);
        }
      },
      publicUrl: (input) =>
        `https://s3.wispace.app/${BUCKET}/${input.publishedKey}`,
      deleteStagingObject: async (input) => {
        if (this.failingDeletes.has(input.stagingKey)) {
          throw new Error('object storage request timed out');
        }
        this.staged.delete(input.stagingKey);
      },
      deletePublishedObject: async (input) => {
        if (this.failingDeletes.has(input.publishedKey)) {
          throw new Error('object storage request timed out');
        }
        this.published.delete(input.publishedKey);
      },
      listPublishedKeysUnder: async (input) =>
        [...this.published].filter((key) => key.startsWith(input.prefix)),
    };
  }
}
