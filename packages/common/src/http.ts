/** Every service in this repository is a function from a Fetch API request to a response. */
export type FetchHandler = (request: Request) => Promise<Response>;

/** An error that is reported to the client as described in Section 5.2 of RFC 6749. */
export class OAuthError extends Error {
  public constructor(public readonly code: string, description: string, public readonly status = 400) {
    super(description);
    this.name = 'OAuthError';
  }
}

export function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

export function oauthErrorResponse(error: OAuthError): Response {
  return json(
    { error: error.code, error_description: error.message },
    { status: error.status, headers: { 'cache-control': 'no-store' } },
  );
}

/** Reads a body, giving up as soon as it is larger than `maxBytes`. Returns undefined in that case. */
export async function readLimited(message: Request | Response, maxBytes: number): Promise<string | undefined> {
  if (!message.body) {
    return '';
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of message.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Reads an OAuth form body. Repeated parameters are only allowed for the names in `repeatable`. */
export async function readForm(request: Request, repeatable: readonly string[] = []): Promise<URLSearchParams> {
  const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') {
    throw new OAuthError('invalid_request', 'The request body must be application/x-www-form-urlencoded.');
  }
  const body = await readLimited(request, 64 * 1024);
  if (body === undefined) {
    throw new OAuthError('invalid_request', 'The request body is too large.', 413);
  }
  const form = new URLSearchParams(body);
  for (const name of new Set(form.keys())) {
    if (form.getAll(name).length > 1 && !repeatable.includes(name)) {
      throw new OAuthError('invalid_request', `The ${name} parameter must not be repeated.`);
    }
  }
  return form;
}

/** Parses an absolute http(s) URL without credentials or a fragment. Returns undefined for anything else. */
export function parseHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/[^\s"<>\\^`{|}\u0000-\u0020]+$/iu.test(value)) {
    return undefined;
  }
  const url = URL.parse(value);
  return url && !url.username && !url.password && !value.includes('#') ? url : undefined;
}

/**
 * Whether `resource` is `base` or lies below it, compared per path segment,
 * so `https://a.example/storage_10` is not inside `https://a.example/storage_1`.
 * An encoded slash or backslash is refused, because servers disagree on what it means.
 */
export function isWithin(base: string, resource: string): boolean {
  const [ b, r ] = [ parseHttpUrl(base), parseHttpUrl(resource) ];
  if (!b || !r || b.origin !== r.origin || b.search || /%2f|%5c/iu.test(r.pathname)) {
    return false;
  }
  const prefix = b.pathname.endsWith('/') ? b.pathname : `${b.pathname}/`;
  return r.pathname === b.pathname || r.pathname.startsWith(prefix);
}
