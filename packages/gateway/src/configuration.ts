import { openIdSuite } from '@lws-components/authorization-server';
import type { FetchHandler, FetchJson, Signer } from '@lws-components/common';
import { parseHttpUrl } from '@lws-components/common';
import type { BridgedProvider } from '@lws-components/identity-bridge';
import { createIdentityBridge } from '@lws-components/identity-bridge';
import type { AccessStore, Enforcement } from '@lws-components/access-grants';
import type { Gateway } from './gateway.js';
import { createGateway } from './gateway.js';
import { createAccessStore, createStorageDirectory, createTableLinks } from './stores.js';
import type { Table } from './table.js';

/** An existing identity provider, as configured for a deployment. */
export interface ProviderConfiguration {
  issuer: string;
  /** Client URI for each client ID of the provider. */
  clients: Record<string, string>;
  accountClaim?: string;
  /** Claims that must have exactly these values, such as `{ "token_use": "id" }`. */
  requiredClaims?: Record<string, string>;
}

type Environment = Record<string, string | undefined>;

export function required(env: Environment, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(`The environment variable ${name} is required.`);
  }
  return value;
}

export function readProviders(env: Environment): ProviderConfiguration[] {
  const providers = JSON.parse(required(env, 'IDENTITY_PROVIDERS')) as ProviderConfiguration[];
  if (!Array.isArray(providers) || providers.length === 0 ||
    !providers.every(({ issuer, clients }): boolean => Boolean(parseHttpUrl(issuer)) && typeof clients === 'object')) {
    throw new Error('IDENTITY_PROVIDERS must be a JSON list of providers with an issuer and clients.');
  }
  return providers;
}

/** Writes one line of JSON for each event, for the log service of the cloud. Never includes tokens. */
export function log(event: string, details: object): void {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));
}

function refused(error: unknown): void {
  log('refused', { reason: error instanceof Error ? error.message : 'unknown' });
}

export interface ServiceParts { env: Environment; table: Table; signer: Signer; fetchJson?: FetchJson }

/** The identity bridge, configured with `ORIGIN` and `IDENTITY_PROVIDERS`. */
export function identityFromEnvironment({ env, table, signer, fetchJson }: ServiceParts): FetchHandler {
  return createIdentityBridge({
    issuer: required(env, 'ORIGIN'),
    signer,
    links: createTableLinks(table),
    providers: readProviders(env).map(({ requiredClaims = {}, ...provider }): BridgedProvider => ({
      ...provider,
      fetchJson,
      check: (claims): boolean => Object.entries(requiredClaims).every(([ name, value ]): boolean => claims[name] === value),
    })),
    onIssued: (event): void => log('credential-issued', event),
    onRefused: refused,
  });
}

/**
 * The gateway, configured with `ORIGIN`, `TRUSTED_ISSUERS` (separated by spaces) and
 * `ACCEPT_ANY_ISSUER` (`true` to accept every OpenID provider that a user's identifier document names).
 */
export function accessFromEnvironment(
  { env, table, signer, fetchJson, enforcement, maxBytes }:
  ServiceParts & { enforcement: (store: AccessStore) => Enforcement; maxBytes?: number },
): Gateway {
  const directory = createStorageDirectory(table);
  const store = createAccessStore(table, directory);
  const origin = required(env, 'ORIGIN');
  return createGateway({
    origin,
    signer,
    directory,
    store,
    maxBytes,
    enforcement: enforcement(store),
    subjectTokens: [ openIdSuite({
      authorizationServer: origin,
      trustedIssuers: (env.TRUSTED_ISSUERS ?? '').split(' ').filter(Boolean),
      acceptAnyIssuer: env.ACCEPT_ANY_ISSUER === 'true',
      fetchJson,
    }) ],
    notify: async(event, record): Promise<void> => log(`${record.kind}-${event}`, {
      id: record.id, storage: record.storage, creator: record.creator,
    }),
    onIssued: (event): void => log('token-issued', event),
    onRefused: refused,
    onError: (error): void => log('error', { reason: error instanceof Error ? error.message : 'unknown' }),
  });
}
