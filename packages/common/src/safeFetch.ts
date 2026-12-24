import { lookup as dnsLookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [ net, prefix ] of [
  [ '0.0.0.0', 8 ], [ '10.0.0.0', 8 ], [ '100.64.0.0', 10 ], [ '127.0.0.0', 8 ], [ '169.254.0.0', 16 ],
  [ '172.16.0.0', 12 ], [ '192.0.0.0', 24 ], [ '192.0.2.0', 24 ], [ '192.88.99.0', 24 ], [ '192.168.0.0', 16 ],
  [ '198.18.0.0', 15 ], [ '198.51.100.0', 24 ], [ '203.0.113.0', 24 ], [ '224.0.0.0', 4 ], [ '240.0.0.0', 4 ],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
// Ranges inside 2000::/3 that embed IPv4 addresses or are not globally routed
for (const [ net, prefix ] of [ [ '2001::', 23 ], [ '2001:db8::', 32 ], [ '2002::', 16 ], [ '3fff::', 20 ] ] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** Whether an IP address is on the public internet. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4: return !blocked.check(address, 'ipv4');
    case 6: return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
    default: return false;
  }
}

export type FetchJson = (url: string) => Promise<unknown>;

export interface SafeFetchOptions { timeoutMs?: number; maxBytes?: number }

/**
 * Fetches JSON from a URL that an unauthenticated caller may have chosen, such as the `sub` of an unverified token.
 *
 * Only HTTPS is used, redirects are not followed, the response size and total time are limited, and connections to
 * private, loopback and link-local addresses are refused. The address check runs in the lookup of the connection
 * itself, so a DNS answer that changes between a check and the connection does not get past it.
 */
export function createSafeFetchJson({ timeoutMs = 5000, maxBytes = 256 * 1024 }: SafeFetchOptions = {}): FetchJson {
  return async(target): Promise<unknown> => new Promise((resolve, reject): void => {
    const url = new URL(target);
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    if (url.protocol !== 'https:' || url.username || url.password) {
      reject(new Error('Only HTTPS URLs without credentials are fetched.'));
      return;
    }
    if (isIP(host) && !isPublicAddress(host)) {
      reject(new Error('Refusing to connect to a non-public address.'));
      return;
    }
    const req = request(url, {
      agent: false,
      headers: { accept: 'application/cid+json, application/cid, application/ld+json;q=0.9, application/json;q=0.8' },
      signal: AbortSignal.timeout(timeoutMs),
      lookup: (hostname, options, callback): void => {
        dnsLookup(hostname, { ...options, all: true }, (error, addresses): void => {
          if (error) {
            callback(error, '', 4);
            return;
          }
          const first = addresses[0];
          if (!first || !addresses.every((entry): boolean => isPublicAddress(entry.address))) {
            callback(new Error('Refusing to connect to a non-public address.'), '', 4);
          } else if (options.all) {
            callback(null, addresses);
          } else {
            callback(null, first.address, first.family);
          }
        });
      },
    }, (response): void => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error(`Unexpected status ${response.statusCode}.`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer): void => {
        size += chunk.length;
        if (size > maxBytes) {
          response.destroy(new Error('The response is too large.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', (): void => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('The response is not JSON.'));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}
