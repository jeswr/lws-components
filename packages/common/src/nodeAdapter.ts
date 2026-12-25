import type { IncomingMessage, RequestListener } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import type { FetchHandler } from './http.js';

/**
 * Runs a handler in a Node.js HTTP server.
 * `publicOrigin` is the origin that clients use. It is configured instead of read from the request,
 * because the Host header is chosen by the caller.
 */
export function toNodeListener(handler: FetchHandler, publicOrigin: string): RequestListener {
  return (message, response): void => {
    (async(): Promise<void> => {
      const result = await handler(toRequest(message, publicOrigin));
      response.statusCode = result.status;
      for (const [ name, value ] of result.headers) {
        response.appendHeader(name, value);
      }
      if (result.body && message.method !== 'HEAD') {
        await pipeline(Readable.fromWeb(result.body as ReadableStream), response);
      } else {
        response.end();
      }
    })().catch((): void => {
      if (response.headersSent) {
        // Closing the connection is the only way left to say that the content is not complete
        response.destroy();
      } else {
        response.statusCode = 500;
        response.end();
      }
    });
  };
}

function toRequest(message: IncomingMessage, publicOrigin: string): Request {
  const headers = new Headers();
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    headers.append(message.rawHeaders[i]!, message.rawHeaders[i + 1]!);
  }
  const hasBody = message.method !== 'GET' && message.method !== 'HEAD';
  // Concatenated, so a path such as "//evil.example/" can not replace the origin
  return new Request(`${publicOrigin}${message.url!.startsWith('/') ? message.url : '/'}`, {
    method: message.method!,
    headers,
    ...hasBody ? { body: message as unknown as BodyInit, duplex: 'half' } : {},
  } as RequestInit);
}
