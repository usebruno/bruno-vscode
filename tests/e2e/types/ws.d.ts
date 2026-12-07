// The part of `ws` the e2e test servers use; the package ships no types and @types/ws is not installed.
declare module 'ws' {
  import type { IncomingMessage, Server as HttpServer } from 'http';
  import type { Server as HttpsServer } from 'https';

  export interface WebSocket {
    send(data: string): void;
    on(event: 'message', listener: (data: Buffer) => void): this;
  }

  export class WebSocketServer {
    constructor(options: { server: HttpServer | HttpsServer });
    on(event: 'connection', listener: (socket: WebSocket, req: IncomingMessage) => void): this;
  }
}
