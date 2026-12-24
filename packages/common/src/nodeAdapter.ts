import type { IncomingMessage, RequestListener } from 'node:http';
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
      response.end(Buffer.from(await result.arrayBuffer()));
    })().catch((): void => {
      if (!response.headersSent) {
        response.statusCode = 500;
      }
      response.end();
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
