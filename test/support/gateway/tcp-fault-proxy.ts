import { once } from 'node:events';
import { type Server, type Socket, connect, createServer } from 'node:net';

/**
 * What the proxy does to traffic between the application and a dependency:
 * - `normal` forwards every byte.
 * - `refuse` closes open connections and stops listening, so a new connection
 *   is refused like a stopped dependency.
 * - `slow` forwards every chunk after `slowMs`, keeping byte order.
 * - `hang` keeps connections open and holds every byte, like a stalled
 *   dependency on a live TCP connection. Held bytes are delivered in order
 *   when the hang ends, because TCP never drops them.
 *
 * Each pair has one FIFO queue, so byte order per direction survives every
 * mode transition (#2331): switching to `normal` releases pending chunks
 * immediately in order; switching to `hang` cancels pending slow timers so
 * an earlier mode's callback cannot bypass the hang or overtake a later
 * byte; switching to `slow` keeps each chunk's remaining delay counted from
 * its arrival. Closing a pair (disconnect, `refuse`, or proxy close) drops
 * its queued bytes and cancels its timer. Queued bytes per pair are bounded
 * at {@link MAX_HELD_BYTES_PER_PAIR}; exceeding the bound destroys the pair
 * instead of retaining payloads without limit.
 */
export type FaultMode = 'normal' | 'refuse' | 'slow' | 'hang';

const MAX_HELD_BYTES_PER_PAIR = 1024 * 1024;
const PORT_RANGE_START = 20_000;
const PORT_RANGE_END = 32_000;
const MAX_BIND_ATTEMPTS = 16;

function pickPort(): number {
  return (
    PORT_RANGE_START +
    Math.floor(Math.random() * (PORT_RANGE_END - PORT_RANGE_START + 1))
  );
}

function isAddressInUse(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'EADDRINUSE'
  );
}

interface QueuedChunk {
  readonly destination: Socket;
  readonly data: Buffer;
  readonly dueAt: number;
}

interface Pair {
  readonly client: Socket;
  readonly upstream: Socket;
  readonly queue: QueuedChunk[];
  queuedBytes: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * `listen()` chooses a random port below the default Linux, Windows, and macOS
 * ephemeral ranges (20000-32000) so exiting `refuse` mode can rebind the same
 * port without an outgoing socket taking it in between (#2714). Another
 * listener that explicitly asks for that exact port can still claim it while
 * the proxy is stopped.
 */
export class TcpFaultProxy {
  private readonly pairs = new Set<Pair>();
  private mode: FaultMode = 'normal';
  private server: Server | undefined;
  private port = 0;
  private closedClients = 0;

  constructor(
    private readonly target: { readonly host: string; readonly port: number },
    private readonly slowMs = 400,
  ) {}

  async listen(): Promise<number> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.bind(pickPort());
        return this.port;
      } catch (error) {
        if (!isAddressInUse(error) || attempt >= MAX_BIND_ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  /** Client connections the proxy has seen close, for cancellation checks. */
  closedClientCount(): number {
    return this.closedClients;
  }

  openConnectionCount(): number {
    return this.pairs.size;
  }

  async setMode(mode: FaultMode): Promise<void> {
    const previous = this.mode;
    this.mode = mode;
    if (mode === 'hang') {
      for (const pair of this.pairs) this.cancelTimer(pair);
    } else if (mode !== 'refuse') {
      for (const pair of this.pairs) this.pump(pair);
    }
    if (mode === 'refuse') {
      this.destroyPairs();
      await this.unbind();
    } else if (previous === 'refuse') {
      await this.bind(this.port);
    }
  }

  async close(): Promise<void> {
    this.mode = 'refuse';
    this.destroyPairs();
    await this.unbind();
  }

  private async bind(port: number): Promise<void> {
    const server = createServer((client) => this.accept(client));
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Fault proxy did not bind a TCP port');
    }
    this.port = address.port;
    this.server = server;
  }

  private async unbind(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    this.server = undefined;
    server.close();
    await once(server, 'close');
  }

  private accept(client: Socket): void {
    if (this.mode === 'refuse') {
      client.destroy();
      return;
    }
    const upstream = connect(this.target);
    const pair: Pair = {
      client,
      upstream,
      queue: [],
      queuedBytes: 0,
      timer: undefined,
    };
    this.pairs.add(pair);
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      this.closedClients += 1;
      this.releasePair(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', close).on('close', close);
    upstream.on('error', close).on('close', close);
    client.on('data', (data) => this.forward(pair, upstream, data));
    upstream.on('data', (data) => this.forward(pair, client, data));
  }

  private forward(pair: Pair, destination: Socket, data: Buffer): void {
    if (!this.pairs.has(pair)) return;
    const dueAt = this.mode === 'slow' ? Date.now() + this.slowMs : Date.now();
    pair.queue.push({ destination, data, dueAt });
    pair.queuedBytes += data.length;
    if (pair.queuedBytes > MAX_HELD_BYTES_PER_PAIR) {
      this.releasePair(pair);
      pair.client.destroy();
      pair.upstream.destroy();
      return;
    }
    this.pump(pair);
  }

  private pump(pair: Pair): void {
    if (!this.pairs.has(pair)) return;
    if (this.mode === 'normal') {
      this.flush(pair);
      return;
    }
    if (this.mode !== 'slow' || pair.timer !== undefined) return;
    const head = pair.queue[0];
    if (head === undefined) return;
    const wait = Math.max(0, head.dueAt - Date.now());
    pair.timer = setTimeout(() => {
      pair.timer = undefined;
      if (this.mode === 'slow') {
        let chunk = pair.queue[0];
        while (
          chunk !== undefined &&
          chunk.dueAt <= Date.now() &&
          this.mode === 'slow'
        ) {
          pair.queue.shift();
          pair.queuedBytes -= chunk.data.length;
          if (!chunk.destination.destroyed) chunk.destination.write(chunk.data);
          chunk = pair.queue[0];
        }
        this.pump(pair);
      } else if (this.mode === 'normal') {
        this.flush(pair);
      }
    }, wait);
  }

  private flush(pair: Pair): void {
    this.cancelTimer(pair);
    let chunk = pair.queue.shift();
    while (chunk !== undefined) {
      pair.queuedBytes -= chunk.data.length;
      if (!chunk.destination.destroyed) chunk.destination.write(chunk.data);
      chunk = pair.queue.shift();
    }
  }

  private cancelTimer(pair: Pair): void {
    if (pair.timer !== undefined) {
      clearTimeout(pair.timer);
      pair.timer = undefined;
    }
  }

  private releasePair(pair: Pair): void {
    this.cancelTimer(pair);
    pair.queue.length = 0;
    pair.queuedBytes = 0;
    this.pairs.delete(pair);
  }

  private destroyPairs(): void {
    for (const pair of this.pairs) {
      this.releasePair(pair);
      pair.client.destroy();
      pair.upstream.destroy();
    }
  }
}
