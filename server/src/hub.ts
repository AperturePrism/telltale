/**
 * Hub — one Durable Object instance shared by all viewers.
 *
 * Holds the live WebSocket fan-out. Uses the Hibernation API so an idle page
 * with no traffic costs nothing: the object is evicted from memory and woken
 * by the next message or by WebSocket activity.
 *
 * The Worker talks to it with fetch():
 *   POST /broadcast  { type, data }   -> push an event to every viewer
 *   GET  /            (Upgrade: websocket) -> subscribe
 */

interface BroadcastBody {
  type: string;
  data: unknown;
}

export class Hub {
  private readonly ctx: DurableObjectState;
  private seq = 0;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/broadcast') {
      const body = (await request.json()) as BroadcastBody;
      this.broadcast(body.type, body.data);
      return new Response('ok');
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    // Hibernatable accept: socket state survives eviction.
    this.ctx.acceptWebSocket(server);

    const sockets = this.ctx.getWebSockets();
    server.send(JSON.stringify({ type: 'hello', data: { seq: this.seq, viewers: sockets.length } }));
    this.broadcastViewers();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return;
    // Keep-alive from the page.
    if (message === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', data: { t: Date.now() } }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
    this.broadcastViewers();
  }

  async webSocketError(ws: WebSocket) {
    try {
      ws.close(1011, 'socket error');
    } catch {
      /* already closed */
    }
    this.broadcastViewers();
  }

  private broadcast(type: string, data: unknown) {
    this.seq += 1;
    const payload = JSON.stringify({ type, data, seq: this.seq });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        /* dropped socket; close handler will clean up */
      }
    }
  }

  private broadcastViewers() {
    const n = this.ctx.getWebSockets().length;
    const payload = JSON.stringify({ type: 'viewers', data: { viewers: n }, seq: this.seq });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        /* ignore */
      }
    }
  }
}
