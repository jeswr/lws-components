import type { JSONWebKeySet, JWTVerifyGetKey } from 'jose';
import { createLocalJWKSet, errors } from 'jose';
import type { FetchJson } from './safeFetch.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface KeyResolverOptions {
  fetchJson: FetchJson;
  /** Path of the metadata document, appended to the issuer. */
  metadataPath: '/.well-known/openid-configuration' | '/.well-known/lws-configuration';
  /** How long keys are used before they are fetched again. */
  maxAgeMs?: number;
  /** Minimum time between two fetches caused by an unknown key ID. */
  cooldownMs?: number;
  /** Maximum number of issuers that are remembered. */
  maxIssuers?: number;
  now?: () => number;
}

interface CacheEntry { fetchedAt: number; keys: ReturnType<typeof createLocalJWKSet> }

/**
 * Finds the signing keys of issuers through their metadata document, and caches them.
 * A token signed with an unknown key causes one new fetch per cooldown period, which supports key rotation.
 */
export class IssuerKeys {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<CacheEntry>>();
  private readonly options: Required<KeyResolverOptions>;

  public constructor(options: KeyResolverOptions) {
    this.options = { maxAgeMs: 600_000, cooldownMs: 30_000, maxIssuers: 1000, now: Date.now, ...options };
  }

  public for(issuer: string): JWTVerifyGetKey {
    return async(header, token) => {
      const { now, maxAgeMs, cooldownMs } = this.options;
      let entry = this.cache.get(issuer);
      if (!entry || now() - entry.fetchedAt > maxAgeMs) {
        entry = await this.refresh(issuer);
      }
      try {
        return await entry.keys(header, token);
      } catch (error: unknown) {
        if (!(error instanceof errors.JWKSNoMatchingKey) || now() - entry.fetchedAt < cooldownMs) {
          throw error;
        }
        return (await this.refresh(issuer)).keys(header, token);
      }
    };
  }

  private async refresh(issuer: string): Promise<CacheEntry> {
    let pending = this.pending.get(issuer);
    if (!pending) {
      pending = this.load(issuer).finally((): void => {
        this.pending.delete(issuer);
      });
      this.pending.set(issuer, pending);
    }
    return pending;
  }

  private async load(issuer: string): Promise<CacheEntry> {
    const { fetchJson, metadataPath, maxIssuers, now } = this.options;
    const metadata = await fetchJson(`${issuer.replace(/\/$/u, '')}${metadataPath}`);
    if (!isObject(metadata) || metadata.issuer !== issuer || typeof metadata.jwks_uri !== 'string') {
      throw new Error(`The metadata of ${issuer} does not describe that issuer.`);
    }
    const jwks = await fetchJson(metadata.jwks_uri);
    const entry = { fetchedAt: now(), keys: createLocalJWKSet(jwks as JSONWebKeySet) };
    this.cache.delete(issuer);
    this.cache.set(issuer, entry);
    if (this.cache.size > maxIssuers) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    return entry;
  }
}
