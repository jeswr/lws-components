import type { AccessQuery, Enforcement, ParsedAccess } from '@lws-components/access-grants';

/** The value to store in OPA for one grant, under `lws_grants/<id>`. */
export function toOpaData(grant: ParsedAccess): Pick<ParsedAccess, 'permissions'> {
  if (grant.type !== 'AccessGrant') {
    throw new Error('Only access grants can be enforced.');
  }
  return { permissions: grant.permissions };
}

export function toOpaInput(query: AccessQuery): AccessQuery {
  return query.format === undefined ? query : { ...query, format: query.format.toLowerCase() };
}

export interface OpaOptions {
  /** URL of the OPA server, such as `http://localhost:8181`. */
  url: string;
  /** Sent as a bearer token. OPA has no access control unless you configure it. */
  token?: string;
  fetch?: typeof fetch;
}

/**
 * Enforces grants through the REST API of one OPA server.
 *
 * OPA keeps data in memory, so load all grants again when it starts. If you run several OPA instances,
 * distribute the grants as a bundle instead, and decide how long a revoked grant may still apply.
 */
export class OpaEnforcement implements Enforcement {
  public constructor(private readonly options: OpaOptions) {}

  public readonly apply: Enforcement['apply'] = async(id, grant): Promise<void> => {
    await this.call('PUT', this.path(id), toOpaData(grant));
  };

  public readonly revoke: Enforcement['revoke'] = async(id): Promise<void> => {
    await this.call('DELETE', this.path(id), undefined, [ 404 ]);
  };

  public async isAllowed(query: AccessQuery): Promise<boolean> {
    const response = await this.call('POST', '/v1/data/lws/allow', { input: toOpaInput(query) });
    return (await response.json() as { result?: unknown }).result === true;
  }

  private path(id: string): string {
    // Hashing is not needed: OPA decodes each path segment, and base64url has no special characters
    return `/v1/data/lws_grants/${Buffer.from(id).toString('base64url')}`;
  }

  private async call(method: string, path: string, body?: unknown, accept: number[] = []): Promise<Response> {
    const response = await (this.options.fetch ?? fetch)(`${this.options.url}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...this.options.token ? { authorization: `Bearer ${this.options.token}` } : {},
      },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok && !accept.includes(response.status)) {
      throw new Error(`OPA answered ${response.status} to ${method} ${path}.`);
    }
    return response;
  }
}
