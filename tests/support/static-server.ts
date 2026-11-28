/**
 * Serves dist/renderer over HTTP using the SAME asset resolution, MIME types
 * and security headers (including the production CSP) that the Electron app
 * protocol handler uses, so browser tests exercise the real policy.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { APP_ORIGIN, mimeTypeFor, resolveAppAsset, securityHeaders } from '../../src/main/security';

export interface StaticServer {
  url: string;
  requests: string[];
  close(): Promise<void>;
}

export async function startStaticServer(rootDir: string): Promise<StaticServer> {
  const requests: string[] = [];
  const server = http.createServer(async (req, res) => {
    const pathAndQuery = req.url ?? '/';
    requests.push(pathAndQuery);
    const file = resolveAppAsset(path.resolve(rootDir), `${APP_ORIGIN}${pathAndQuery.split('?')[0]}`);
    const headers = securityHeaders();
    if (!file) {
      res.writeHead(404, headers).end('Not found');
      return;
    }
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, { ...headers, 'content-type': mimeTypeFor(file) }).end(body);
    } catch {
      res.writeHead(404, headers).end('Not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
