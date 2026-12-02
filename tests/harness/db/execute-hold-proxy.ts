import { createConnection, createServer, type Socket } from "node:net";

// Test-only TCP proxy for the PostgreSQL extended query protocol (plain local fixture transport; it cannot carry
// TLS). It reproduces the gap between Bind and Execute of one statement: PostgreSQL 17 takes the snapshot of a
// one-SELECT portal when the Bind message is processed (PortalStart), but sets statement_timestamp() when the Execute
// message is processed. node-pg sends Parse, Bind, Describe, Execute and Sync together, so a test cannot otherwise
// commit anything in between. For a statement whose Parse text matches `holdOn`, the proxy forwards Parse and Bind
// with a Flush after them, reports `bound` once PostgreSQL answers BindComplete (the snapshot is taken), and withholds
// every later frame of the caller until `release()`. Only the first `times` matching statements are held. Production
// code must never import this file (production-no-tests).

const FLUSH_FRAME = Buffer.from([72, 0, 0, 0, 4]);

export type ExecuteHoldProxy = {
  url: string;
  /** Resolves once the n-th (1-based) held statement has been bound by PostgreSQL. */
  bound(n: number): Promise<void>;
  /** Forwards the frames withheld for the current hold (Describe, Execute, Sync, ...). */
  release(): void;
  /** How many statements were held (TST-FLT-001). */
  fired(): number;
  close(): Promise<void>;
};

export async function startExecuteHoldProxy(
  target: URL,
  options: { holdOn: RegExp; times?: number },
): Promise<ExecuteHoldProxy> {
  const times = options.times ?? 1;
  const sockets = new Set<Socket>();
  const boundWaiters = new Map<number, () => void>();
  const boundDone = new Set<number>();
  let fired = 0;
  let releaseCurrent: (() => void) | undefined;
  const markBound = (n: number) => {
    boundDone.add(n);
    boundWaiters.get(n)?.();
  };
  const server = createServer((downstream) => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port || 5432) });
    sockets.add(downstream);
    sockets.add(upstream);
    let startup = true;
    let incoming = Buffer.alloc(0);
    let outgoing = Buffer.alloc(0);
    // Set by a matching Parse; the next Bind starts the hold.
    let armed = false;
    // While set, the caller's frames are kept here instead of being sent upstream.
    let held: Buffer[] | undefined;
    // The number of the hold whose BindComplete is awaited.
    let awaitingBind: number | undefined;
    downstream.on("data", (chunk) => {
      incoming = Buffer.concat([incoming, chunk]);
      while (incoming.length >= (startup ? 4 : 5)) {
        const size = startup ? incoming.readInt32BE(0) : 1 + incoming.readInt32BE(1);
        if (incoming.length < size) break;
        const frame = Buffer.from(incoming.subarray(0, size));
        incoming = incoming.subarray(size);
        if (held !== undefined) {
          held.push(frame);
          continue;
        }
        upstream.write(frame);
        if (startup) {
          startup = false;
          continue;
        }
        if (frame[0] === 80 && fired < times && options.holdOn.test(frame.subarray(5).toString()))
          armed = true;
        else if (frame[0] === 66 && armed) {
          armed = false;
          fired += 1;
          awaitingBind = fired;
          upstream.write(FLUSH_FRAME);
          const queue: Buffer[] = [];
          held = queue;
          releaseCurrent = () => {
            held = undefined;
            for (const kept of queue) upstream.write(kept);
          };
        }
      }
    });
    upstream.on("data", (chunk) => {
      outgoing = Buffer.concat([outgoing, chunk]);
      while (outgoing.length >= 5) {
        const size = 1 + outgoing.readInt32BE(1);
        if (outgoing.length < size) break;
        const frame = outgoing.subarray(0, size);
        outgoing = outgoing.subarray(size);
        // BindComplete ('2') of the held statement: its snapshot has been taken.
        if (frame[0] === 50 && awaitingBind !== undefined) {
          markBound(awaitingBind);
          awaitingBind = undefined;
        }
        downstream.write(frame);
      }
    });
    upstream.on("error", () => {
      upstream.destroy();
      downstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      downstream.destroy();
    });
    downstream.on("error", () => {
      upstream.destroy();
      downstream.destroy();
    });
    downstream.on("close", () => {
      sockets.delete(downstream);
      upstream.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Proxy listener missing");
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    bound: (n) =>
      boundDone.has(n)
        ? Promise.resolve()
        : new Promise<void>((resolve) => boundWaiters.set(n, resolve)),
    release: () => {
      const release = releaseCurrent;
      releaseCurrent = undefined;
      release?.();
    },
    fired: () => fired,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
