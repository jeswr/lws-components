import { isUtf8 } from 'node:buffer';
import type { FetchHandler } from './http.js';

/** The parts of an API Gateway HTTP API (payload format 2.0) or Lambda function URL event that are used. */
export interface LambdaHttpEvent {
  rawPath: string;
  rawQueryString: string;
  headers: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded: boolean;
  requestContext: { http: { method: string } };
}

export interface LambdaHttpResult { statusCode: number; headers: Record<string, string>; body: string; isBase64Encoded?: boolean }

/** Runs a handler in AWS Lambda, behind an API Gateway HTTP API or a function URL. */
export function toLambdaHandler(
  handler: FetchHandler,
  publicOrigin: string,
): (event: LambdaHttpEvent) => Promise<LambdaHttpResult> {
  return async(event): Promise<LambdaHttpResult> => {
    const { method } = event.requestContext.http;
    const headers = new Headers();
    for (const [ name, value ] of Object.entries(event.headers)) {
      if (value !== undefined) {
        headers.set(name, value);
      }
    }
    const body = event.body === undefined || method === 'GET' || method === 'HEAD' ?
      undefined :
      Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
    const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
    const response = await handler(new Request(`${publicOrigin}${event.rawPath}${query}`, { method, headers, body }));
    const content = Buffer.from(await response.arrayBuffer());
    // Content can be anything, whatever its media type says. Text is sent as it is, unless its many escaped
    // characters would make the answer larger than Base64 does: Lambda limits the size of the encoded answer
    const text = isUtf8(content) ? content.toString('utf8') : undefined;
    const isText = text !== undefined && Buffer.byteLength(JSON.stringify(text)) <= Math.max(1024, content.length * 4 / 3);
    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers),
      body: isText ? text : content.toString('base64'),
      isBase64Encoded: !isText,
    };
  };
}
