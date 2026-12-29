import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { type Server, type Socket, connect, createServer } from 'node:net';

import { TcpFaultProxy } from './tcp-fault-proxy';

const SLOW_MS = 80;

// real-timer-ok: the fault proxy is a real-socket harness; transition timing is the subject under test
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

async function waitFor(
  predicate: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting: ${description}`);
    await delay(10);
  }
}

interface Target {
  readonly port: number;
  received: () => string;
  close: () => Promise<void>;
}

async function startTarget(
  onFirstData?: (socket: Socket) => void,
): Promise<Target> {
  const sockets = new Set<Socket>();
  let received = '';
  let greeted = false;
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (data: Buffer) => {
      received += data.toString('utf8');
      if (!greeted) {
        greeted = true;
        onFirstData?.(socket);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('target server has no port');
  }
  return {
    port: address.port,
    received: () => received,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface Client {
  readonly socket: Socket;
  received: () => string;
  readonly closed: Promise<boolean>;
}

async function connectClient(port: number): Promise<Client> {
  const socket = connect(port, '127.0.0.1');
  const chunks: string[] = [];
  socket.on('data', (data: Buffer) => chunks.push(data.toString('utf8')));
  let markClosed: (closed: boolean) => void = () => undefined;
  const closed = new Promise<boolean>((resolve) => {
    markClosed = resolve;
  });
  socket.once('close', () => markClosed(true));
  socket.once('error', () => markClosed(true));
  await once(socket, 'connect');
  return { socket, received: () => chunks.join(''), closed };
}

function ephemeralRange(): readonly [number, number] {
  if (process.platform !== 'linux') return [32_768, 65_535];
  const [low, high] = readFileSync(
    '/proc/sys/net/ipv4/ip_local_port_range',
    'utf8',
  )
    .trim()
    .split(/\s+/u)
    .map(Number);
  if (
    low === undefined ||
    high === undefined ||
    !Number.isFinite(low) ||
    !Number.isFinite(high)
  ) {
    throw new Error('Could not read Linux ephemeral port range');
  }
  return [low, high];
}

describe('TcpFaultProxy (#2331)', () => {
  let target: Target | undefined;
  let proxy: TcpFaultProxy | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    client?.socket.destroy();
    await proxy?.close();
    await target?.close();
    client = undefined;
    proxy = undefined;
    target = undefined;
  });

  async function setup(
    onFirstData?: (socket: Socket) => void,
  ): Promise<number> {
    target = await startTarget(onFirstData);
    proxy = new TcpFaultProxy(
      { host: '127.0.0.1', port: target.port },
      SLOW_MS,
    );
    return proxy.listen();
  }

  it('forwards traffic in both directions in normal mode', async () => {
    const port = await setup((socket) => socket.write('upstream-ok'));
    client = await connectClient(port);

    client.socket.write('AB');
    await waitFor(() => target?.received() === 'AB', 'upstream receives AB');
    await waitFor(
      () => client?.received() === 'upstream-ok',
      'client receives reply',
    );
    expect(client?.received()).toBe('upstream-ok');
  });

  it('keeps byte order when switching slow to normal with a write pending', async () => {
    const port = await setup();
    client = await connectClient(port);
    await proxy?.setMode('slow');

    client.socket.write('A');
    await proxy?.setMode('normal');
    client.socket.write('B');

    await waitFor(
      () => target?.received() === 'AB',
      'upstream receives AB in order',
    );
    expect(target?.received()).toBe('AB');
  });

  it('holds pending slow bytes through hang and delivers them in order on recovery', async () => {
    const port = await setup();
    client = await connectClient(port);
    await proxy?.setMode('slow');

    client.socket.write('A');
    await proxy?.setMode('hang');
    await delay(SLOW_MS * 3);
    expect(target?.received()).toBe('');

    client.socket.write('B');
    await delay(50);
    expect(target?.received()).toBe('');

    await proxy?.setMode('normal');
    await waitFor(
      () => target?.received() === 'AB',
      'upstream receives AB after hang',
    );
  });

  it('delivers held bytes in order when hang switches to slow', async () => {
    const port = await setup();
    client = await connectClient(port);
    await proxy?.setMode('hang');

    client.socket.write('A');
    client.socket.write('B');
    await proxy?.setMode('slow');

    await waitFor(
      () => target?.received() === 'AB',
      'upstream receives AB after slow',
    );
    expect(target?.received()).toBe('AB');
  });

  it('cancels pending slow writes on close and leaves no connections', async () => {
    const port = await setup();
    client = await connectClient(port);
    await proxy?.setMode('slow');
    client.socket.write('A');

    await proxy?.close();
    await delay(SLOW_MS * 3);

    expect(target?.received()).toBe('');
    expect(proxy?.openConnectionCount()).toBe(0);
  });

  it('releases held bytes when the client disconnects during hang', async () => {
    const port = await setup();
    client = await connectClient(port);
    await proxy?.setMode('hang');
    client.socket.write('A');

    client.socket.destroy();
    await waitFor(() => proxy?.openConnectionCount() === 0, 'pair released');

    await proxy?.setMode('normal');
    await delay(150);
    expect(target?.received()).toBe('');
  });

  it('keeps upstream-to-client byte order under slow mode', async () => {
    // real-timer-ok: real sockets must observe the target's deliberately separated writes
    const port = await setup((socket) => {
      socket.write('A');
      setTimeout(() => {
        if (!socket.destroyed) socket.write('B');
      }, 30);
    });
    client = await connectClient(port);
    await proxy?.setMode('slow');

    client.socket.write('go');
    await waitFor(
      () => client?.received() === 'AB',
      'client receives AB in order',
    );
    expect(client?.received()).toBe('AB');
  });

  it('destroys a pair that exceeds the held-bytes bound during hang', async () => {
    const port = await setup();
    client = await connectClient(port);
    await proxy?.setMode('hang');

    client.socket.write(Buffer.alloc(1024 * 1024 + 1, 0x61));

    const closed = await Promise.race([
      client.closed,
      delay(3_000).then(() => false),
    ]);
    expect(closed).toBe(true);
    await waitFor(
      () => proxy?.openConnectionCount() === 0,
      'pair destroyed at bound',
    );
  });

  it('refuses new connections in refuse mode and serves again after recovery', async () => {
    const port = await setup();
    await proxy?.setMode('refuse');

    const refused = connect(port, '127.0.0.1');
    const outcome = await Promise.race([
      once(refused, 'error').then(([error]: unknown[]) =>
        typeof error === 'object' && error !== null && 'code' in error
          ? error.code
          : 'unknown',
      ),
      delay(2_000).then(() => 'timeout' as const),
    ]);
    expect(outcome).toBe('ECONNREFUSED');
    refused.destroy();

    await proxy?.setMode('normal');
    client = await connectClient(port);
    client.socket.write('AB');
    await waitFor(
      () => target?.received() === 'AB',
      'traffic flows after recovery',
    );
  });

  it('binds outside the system ephemeral range and keeps the same port after refuse', async () => {
    const port = await setup();
    const [low, high] = ephemeralRange();
    expect(port < low || port > high).toBe(true);

    await proxy?.setMode('refuse');
    await proxy?.setMode('normal');

    client = await connectClient(port);
    expect(client.socket.remotePort).toBe(port);
    client.socket.write('AB');
    await waitFor(
      () => target?.received() === 'AB',
      'traffic flows on the same port after recovery',
    );
  });

  it('retries with another port when the first chosen port is already in use', async () => {
    target = await startTarget();
    const occupant = new TcpFaultProxy(
      { host: '127.0.0.1', port: target.port },
      SLOW_MS,
    );
    const realRandom = Math.random;
    const randomSpy = jest.spyOn(Math, 'random');
    try {
      randomSpy.mockReturnValue(0);
      const takenPort = await occupant.listen();
      expect(randomSpy).toHaveBeenCalled();

      randomSpy.mockClear();
      randomSpy
        .mockImplementation(realRandom)
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0.5);
      proxy = new TcpFaultProxy(
        { host: '127.0.0.1', port: target.port },
        SLOW_MS,
      );
      const port = await proxy.listen();

      expect(randomSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(port).not.toBe(takenPort);
      client = await connectClient(port);
      expect(client.socket.remotePort).toBe(port);
    } finally {
      randomSpy.mockRestore();
      await occupant.close();
    }
  });
});
