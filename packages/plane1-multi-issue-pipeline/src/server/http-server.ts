/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createMipRouteHandler, type MipRouteHandlerOptions } from './route-handler.js';
import type { MipServicePort } from './service-port.js';

const HOST = '127.0.0.1';
export const DEFAULT_MIP_PORT = 4312;

export interface MipHttpServerOptions extends MipRouteHandlerOptions {
  port?: number;
}

export class MipHttpServer {
  readonly #server: Server;

  constructor(service: MipServicePort, private readonly options: MipHttpServerOptions) {
    const handle = createMipRouteHandler(service, options);
    this.#server = createServer({ requireHostHeader: false }, (req, res) => {
      void this.#respond(req, res, handle);
    });
  }

  get address(): { host: string; port: number; url: string } | null {
    const address = this.#server.address();
    if (!address || typeof address === 'string') return null;
    return { host: HOST, port: address.port, url: `http://${HOST}:${address.port}` };
  }

  async start() {
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        this.#server.off('error', onError);
        resolve();
      };
      const onError = (error: Error) => {
        this.#server.off('listening', onListening);
        reject(error);
      };
      // Reject a second start before registering listeners for the first one.
      if (this.#server.listening) return reject(new Error('MIP server is already listening'));
      this.#server.once('error', onError);
      this.#server.once('listening', onListening);
      try {
        this.#server.listen(this.options.port ?? DEFAULT_MIP_PORT, HOST);
      } catch (error) {
        this.#server.off('listening', onListening);
        this.#server.off('error', onError);
        reject(error);
      }
    });
    return this.address!;
  }

  async stop(): Promise<void> {
    if (!this.#server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => error ? reject(error) : resolve());
    });
  }

  async #respond(
    req: IncomingMessage, res: ServerResponse, handle: ReturnType<typeof createMipRouteHandler>,
  ): Promise<void> {
    try {
      const target = req.url ?? '';
      const path = target.split('?', 1)[0] ?? '';
      if (!path.startsWith('/') || path.startsWith('//') ||
          path.includes('\\') || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, code: 'MIP_INVALID_PATH' }));
        return;
      }
      const headers = new Headers();
      for (const [name, values] of Object.entries(req.headersDistinct)) {
        for (const value of values ?? []) headers.append(name, value);
      }
      const method = req.method ?? 'GET';
      const init: RequestInit & { duplex?: 'half' } = { method, headers };
      if (method !== 'GET' && method !== 'HEAD') {
        init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        init.duplex = 'half';
      }
      const response = await handle(new Request(`http://${HOST}${target}`, init));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      }
      res.end(JSON.stringify({ ok: false, code: 'MIP_TRANSPORT_FAILURE' }));
    } finally {
      req.resume();
    }
  }
}
