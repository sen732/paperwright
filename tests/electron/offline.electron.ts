/**
 * Paperwright makes no network requests. The program is started with a proxy that only this test runs, so any request that Electron or
 * Chromium makes on its own (dictionaries, component updates) arrives here and is recorded instead of leaving the computer.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { makeTextPdf } from '../support/fixtures';
import { closeApp, launch, openFile, suite } from './windows-support';

describe('offline', suite, () => {
  it('asks for nothing from the network in a first start with a document', async () => {
    const asked: string[] = [];
    const proxy = http.createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      response.statusCode = 502;
      response.end();
    });
    proxy.on('connect', (request, socket) => {
      asked.push(`CONNECT ${request.url}`);
      socket.end('HTTP/1.1 502 Refused\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-offline-'));
    const file = path.join(dir, 'doc.pdf');
    fs.writeFileSync(file, await makeTextPdf(['Offline']));
    const running = await launch(1, { switches: [`--proxy-server=127.0.0.1:${(proxy.address() as AddressInfo).port}`] });
    try {
      // (this branch opens the document through the Open command; starting with a file is on the features branch)
      await openFile(running, file, 1);
      // Chromium starts some of its own requests a little after the start.
      await running.window.waitForTimeout(12_000);
      // The recording works: a request made on purpose is seen.
      await running.app.evaluate(({ net }) => net.fetch('http://paperwright.invalid/probe').then(() => undefined, () => undefined));
      assert.deepEqual(asked, ['GET http://paperwright.invalid/probe']);
    } finally {
      await closeApp(running);
      proxy.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
