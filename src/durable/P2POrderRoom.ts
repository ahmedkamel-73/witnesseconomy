export class P2POrderRoom {
  state: any;
  env: any;
  sessions: Map<WebSocket, any>;
  orderId: string | null;
  constructor(state: any, env: any) {
    this.state = state;
    this.env = env;
    this.sessions = new Map();
    this.orderId = null;
  }
  async fetch(request: Request) {
    const url = new URL(request.url);
    const orderId = url.searchParams.get('orderId');
    const token = request.headers.get('Authorization')?.replace('Bearer ', '') || url.searchParams.get('token');
    if (url.pathname.endsWith('/websocket')) {
      if (!token) return new Response('Auth required', { status: 401 });
      const session = await this.env.SESSION_KV.get(token, { type: 'json' }) as any;
      if (!session) return new Response('Invalid session', { status: 401 });
      if (orderId) {
        const order = await this.env.DB.prepare('SELECT * FROM p2p_orders WHERE id=?').bind(orderId).first() as any;
        if (!order) return new Response('Order not found', { status: 404 });
        if (order.buyer_id !== session.id && order.seller_id !== session.id) return new Response('Not authorized', { status: 403 });
        this.orderId = orderId;
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      server.accept();
      this.sessions.set(server, { userId: session.id, username: session.username, orderId });
      server.addEventListener('close', () => { this.sessions.delete(server); });
      server.addEventListener('message', async (event) => {
        try {
          const data = JSON.parse(event.data as string);
          const userData = this.sessions.get(server);
          if (!userData) return;
          if (!data.type) return;
          if (data.type === 'chat_message') {
            if (!data.message || typeof data.message !== 'string') return;
            if (data.message.length > 500) return;
          }
          if (this.orderId && data.orderId && data.orderId != this.orderId) return;
          for (const [ws, info] of this.sessions.entries()) {
            if (ws !== server && info.orderId === userData.orderId) {
              try {
                ws.send(JSON.stringify({ ...data, sender: userData.username, userId: userData.userId, timestamp: new Date().toISOString() }));
              } catch {}
            }
          }
        } catch {}
      });
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('P2POrderRoom - use /websocket?orderId=xxx&token=xxx');
  }
}
