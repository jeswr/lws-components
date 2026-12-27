import type { AccessQuery, Action } from '@lws-components/access-grants';
import type { FetchHandler, FetchJson } from '@lws-components/common';
import { createSafeFetchJson, IssuerKeys, json } from '@lws-components/common';
import type { Storage, StorageDirectory, Table } from '@lws-components/gateway';
import type { Credentials } from '@lws-components/resource-server';
import { LwsResourceServer, UnauthorizedError } from '@lws-components/resource-server';
import { Parser } from 'n3';
import { applyJsonPatch, JsonPatchError } from './jsonPatch.js';
import type { ClientLinks, ManagedLinks } from './links.js';
import {
  baseType, LinkError, LINKSET_TYPE, LWS, parseLinkHeader, readClientLinks, readLinkset, toLinkHeader, toLinkset,
} from './links.js';
import type { Bytes, ByteRange, ObjectStore } from './objectStore.js';
import type { ContainerRecord, Content, DataRecord, Resource, ResourceRecord } from './repository.js';
import { ContentTooLargeError, newContainer, newData, StorageRepository } from './repository.js';

const CONTEXT = 'https://www.w3.org/ns/lws/v1';
const CONTAINER_TYPE = `application/ld+json; profile="${CONTEXT}"`;
const JSON_PATCH = 'application/json-patch+json';
/** Documents that are read into memory: descriptions, linksets, patches, and what a patch is applied to. */
const MAX_DOCUMENT = 1024 * 1024;
const ATTEMPTS = 5;

/** Decides whether grants allow operations. The answer has one entry for each query, in the same order. */
export interface Authorizer {
  areAllowed: (storage: string, queries: readonly AccessQuery[]) => Promise<boolean[]>;
}

/** Uses an engine that decides about one operation at a time, such as Verified Permissions or OPA. */
export function authorizeEach(isAllowed: (query: AccessQuery) => Promise<boolean>, concurrency = 10): Authorizer {
  return {
    areAllowed: async(_storage, queries): Promise<boolean[]> => {
      const results: boolean[] = [];
      for (let i = 0; i < queries.length; i += concurrency) {
        results.push(...await Promise.all(queries.slice(i, i + concurrency).map(isAllowed)));
      }
      return results;
    },
  };
}

/** One decision about a request, for the audit log. */
export interface AccessDecision {
  storage: string;
  action: Action;
  resource: string;
  subject?: string;
  client?: string;
  allowed: boolean;
  /** Whether the agent controls the storage, or a grant was looked for. */
  by: 'controller' | 'grant';
}

export interface StorageServerOptions {
  directory: StorageDirectory;
  /** Holds the metadata. Use another table than the one with the grants, so that this server can only read those. */
  table: Table;
  objects: ObjectStore;
  authorizer: Authorizer;
  /** Issuer identifier of the authorization server. */
  authorizationServer: string;
  /** Where clients can ask for and grant access, for the storage description. */
  accessEndpoints?: { requests: string; grants: string };
  fetchJson?: FetchJson;
  /** Called for every decision, before the operation. The operation fails if this fails. */
  audit?: (decision: AccessDecision) => Promise<void> | void;
  /** Called with the cause of every 500 response. */
  onError?: (error: unknown) => void;
  /** Largest resource that is accepted. */
  maxBytes?: number;
  /** Larger resources are not sent by this server. The client is redirected to a signed URL of the object store. */
  redirectAbove?: number;
  pageSize?: number;
}

export interface StorageServer {
  handler: FetchHandler;
  /** Removes what interrupted writes and recursive deletions left behind. Run this every few minutes. */
  sweep: StorageRepository['sweep'];
}

class HttpError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** What a request is about, after its URL was read. */
type Aspect = 'root' | 'linkset' | 'description';

interface Context {
  request: Request;
  url: URL;
  storage: Storage;
  /** URI of the storage, ending in a slash. */
  base: string;
  tokens: LwsResourceServer;
  caller?: Credentials;
}

/**
 * A server for the Linked Web Storage core protocol.
 *
 * For a storage at `https://storage.example/alice`:
 *
 * - `/alice` is the storage description
 * - `/alice/root/` is the root container, and everything below it a resource
 * - `/alice/linkset/…` and `/alice/description/…` are the auxiliary resources of `/alice/root/…`
 */
export function createStorageServer(options: StorageServerOptions): StorageServer {
  const {
    directory, authorizer, authorizationServer, maxBytes = 100 * 1024 * 1024, redirectAbove = Infinity, pageSize = 500,
  } = options;
  const repository = new StorageRepository(options.table, options.objects);
  const fetchJson = options.fetchJson ?? createSafeFetchJson();
  const keys = new IssuerKeys({ fetchJson, metadataPath: '/.well-known/lws-configuration' });
  const tokensFor = (storage: Storage): LwsResourceServer =>
    new LwsResourceServer({ realms: [ storage.uri ], authorizationServer, fetchJson, keys });

  // Access

  function query(
    { caller }: Context,
    action: Action,
    { uri, record, ancestors }: Pick<Resource, 'uri' | 'ancestors'> & { record?: Pick<ResourceRecord, 'types'> & { kind?: string } },
    format?: string,
  ): AccessQuery {
    return {
      subject: caller?.subject,
      client: caller?.client,
      action,
      resource: uri,
      containers: ancestors.map((ancestor): string => ancestor.uri),
      types: record ? [ baseType(record.kind === 'container'), ...record.types ] : [],
      format: format?.split(';')[0]!.trim().toLowerCase(),
      now: Date.now(),
    };
  }

  const formatOf = (record: ResourceRecord): string | undefined => record.kind === 'data' ? record.content.contentType : undefined;

  function isController({ caller, storage }: Context): boolean {
    return caller !== undefined && storage.controllers.includes(caller.subject) &&
      (storage.clients === undefined || storage.clients.includes(caller.client));
  }

  async function allows(context: Context, ...queries: AccessQuery[]): Promise<boolean> {
    const controller = isController(context);
    const allowed = controller || (await authorizer.areAllowed(context.storage.uri, queries)).every(Boolean);
    const { action, resource, subject, client } = queries[0]!;
    await options.audit?.({
      storage: context.storage.uri, action, resource, subject, client, allowed, by: controller ? 'controller' : 'grant',
    });
    return allowed;
  }

  async function demand(context: Context, ...queries: AccessQuery[]): Promise<void> {
    if (!await allows(context, ...queries)) {
      throw denied(context);
    }
  }

  function denied({ caller, tokens, request }: Context): Error {
    return caller ?
      new HttpError(403, 'You do not have access.') :
      new UnauthorizedError('Credentials are required.', tokens.challenge(request.url));
  }

  // Resources

  function links({ storage, base }: Context, { uri, record, ancestors }: Resource): ManagedLinks {
    const path = uri.slice(`${base}root/`.length);
    return {
      uri,
      storage: storage.uri,
      linkset: `${base}linkset/${path}`,
      description: `${base}description/${path}`,
      parent: ancestors.at(-1)?.uri,
      isContainer: record.kind === 'container',
    };
  }

  const linkHeader = (context: Context, resource: Resource): string => toLinkHeader(resource.record, links(context, resource));

  /** Finds the resource that a URL is about. Whoever may not know whether it exists gets the same answer if it does not. */
  async function resolve(context: Context, path: string): Promise<{ root: Resource<ContainerRecord>; resource: Resource }> {
    const root = await repository.root(context.storage.uri, `${context.base}root/`);
    const segments = path.match(/[^/]+\/?|\//gu) ?? [];
    const { resource, nearest } = await repository.find(root, segments);
    if (resource) {
      return { root, resource };
    }
    const container = nearest.at(-1)!;
    const knows = await allows(context, query(context, 'read', container)) ||
      await allows(context, query(context, 'read', { uri: `${root.uri}${path}`, ancestors: nearest }));
    throw knows ? new HttpError(404, 'There is no such resource.') : denied(context);
  }

  /** Checks conditional headers (RFC 9110). Pass the date only if the resource is sent with a Last-Modified header. */
  function precondition({ request }: Context, etag: string, modified?: string): void {
    const none = request.headers.get('if-none-match');
    if (hasChanged(request, etag, modified) || (none !== null && lists(none, etag, false))) {
      throw new HttpError(412, 'The resource has changed, or does not meet the condition.');
    }
  }

  /**
   * Applies a change to the newest state of a resource, and again if another request was faster.
   * `prepare` checks access and conditions, because both can depend on the state.
   */
  async function change(
    context: Context,
    path: string,
    prepare: (resource: Resource) => Promise<Partial<DataRecord> & Partial<Pick<ContainerRecord, 'types' | 'links'>>>,
  ): Promise<Resource> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const { resource } = await resolve(context, path);
      const updated = await repository.update(resource, await prepare(resource) as Partial<ResourceRecord>);
      if (updated) {
        return updated;
      }
    }
    throw new HttpError(409, 'The resource is being changed by others. Try again.');
  }

  // Operations

  function describe({ storage, base }: Context): Response {
    const service = (type: string, serviceEndpoint: string, specification: string): object =>
      ({ type, serviceEndpoint, conformsTo: [ `https://www.w3.org/TR/${specification}/` ]});
    return json({
      '@context': [ 'https://www.w3.org/ns/cid/v1', CONTEXT ],
      'id': storage.uri,
      'type': 'Storage',
      'service': [
        service('StorageRoot', `${base}root/`, 'lws10-core'),
        ...options.accessEndpoints ?
          [
            service('AccessRequestService', options.accessEndpoints.requests, 'lws10-odrl-profile'),
            service('AccessGrantService', options.accessEndpoints.grants, 'lws10-odrl-profile'),
          ] :
          [],
      ],
    }, { headers: {
      'content-type': 'application/cid',
      'cache-control': 'public, max-age=300',
      'link': `<${storage.uri}>; rel="${LWS}storage"`,
    }});
  }

  async function readContainer(context: Context, container: Resource<ContainerRecord>): Promise<Response> {
    const { request, url } = context;
    const accept = request.headers.get('accept');
    if (accept !== null && !/(?:^|[,\s])(?:\*\/\*|application\/(?:\*|ld\+json|json))\s*(?:[;,]|$)/iu.test(accept)) {
      throw new HttpError(406, `Containers are available as ${CONTAINER_TYPE}.`);
    }
    const all = await repository.members(container);
    const allowed = isController(context) || all.length === 0 ?
      all :
      await authorizer.areAllowed(
        context.storage.uri,
        all.map((member): AccessQuery => query(context, 'read', member, formatOf(member.record))),
      ).then((decisions) => all.filter((_, i): boolean => decisions[i]!));
    const after = url.searchParams.get('after');
    const rest = after === null ? allowed : allowed.filter(({ address }): boolean => address.key > after);
    const page = rest.slice(0, pageSize);
    const pageLink = (rel: string, name?: string): string =>
      `<${container.uri}${name === undefined ? '' : `?after=${encodeURIComponent(name)}`}>; rel="${rel}"`;
    const body = JSON.stringify({
      '@context': CONTEXT,
      'id': container.uri,
      'type': container.record.types.length > 0 ? [ 'Container', ...container.record.types ] : 'Container',
      'totalItems': allowed.length,
      'items': page.map(({ uri, record }) => {
        const type = record.kind === 'data' ? 'DataResource' : 'Container';
        return {
          id: uri,
          type: record.types.length > 0 ? [ type, ...record.types ] : type,
          modified: record.modified,
          ...record.kind === 'data' ?
            { representations: [{ format: record.content.contentType, size: record.content.size }]} :
            {},
        };
      }),
    });
    const headers = {
      'content-type': CONTAINER_TYPE,
      'vary': 'accept, authorization',
      'link': [
        linkHeader(context, container),
        ...allowed.length > pageSize ? [ pageLink('first') ] : [],
        ...rest.length > pageSize ? [ pageLink('next', page.at(-1)!.address.key) ] : [],
      ].join(', '),
    };
    return document(request, body, await hashTag(body, container.record.linksVersion), headers);
  }

  async function readContent(
    context: Context,
    content: Content,
    headers: Record<string, string>,
    modified?: string,
  ): Promise<Response | undefined> {
    const { request } = context;
    const etag = tag(content.version);
    const common = { ...headers, etag, 'accept-ranges': 'bytes', 'content-type': content.contentType };
    if (hasChanged(request, etag, modified)) {
      throw new HttpError(412, 'The resource has changed.');
    }
    if (isNotModified(request, etag, modified)) {
      return new Response(null, { status: 304, headers: { ...headers, etag }});
    }
    if (request.method === 'HEAD') {
      return new Response(null, { headers: { ...common, 'content-length': `${content.size}` }});
    }
    const condition = request.headers.get('if-range');
    const range = condition === null || condition === etag ? parseRange(request.headers.get('range'), content.size) : undefined;
    if (range === 'unsatisfiable') {
      throw new HttpError(416, 'The range is outside the resource.', { 'content-range': `bytes */${content.size}` });
    }
    const size = range ? range.end - range.start + 1 : content.size;
    if (size > redirectAbove) {
      const location = await repository.signedUrl(content, 60);
      if (!location) {
        throw new Error('The object store can not sign URLs, but large resources have to be redirected.');
      }
      return new Response(null, { status: 307, headers: { ...headers, location, 'cache-control': 'no-store' }});
    }
    const body = await repository.read(content, range);
    return body && new Response(body as BodyInit, {
      status: range ? 206 : 200,
      headers: {
        ...common,
        'content-length': `${size}`,
        ...range ? { 'content-range': `bytes ${range.start}-${range.end}/${content.size}` } : {},
      },
    });
  }

  async function read(context: Context, aspect: Aspect, path: string): Promise<Response> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const { resource } = await resolve(context, path);
      const { record } = resource;
      await demand(context, query(context, 'read', resource, formatOf(record)));
      if (aspect === 'linkset') {
        const body = JSON.stringify(toLinkset(record, links(context, resource)));
        return document(context.request, body, tag(record.linksVersion), {
          ...auxiliaryHeaders(context, resource), 'content-type': LINKSET_TYPE, 'accept-patch': JSON_PATCH,
        });
      }
      if (aspect === 'root' && record.kind === 'container') {
        return readContainer(context, resource as Resource<ContainerRecord>);
      }
      const content = aspect === 'description' ? record.description : (record as DataRecord).content;
      if (!content) {
        return document(context.request, '', tag(record.id), { ...auxiliaryHeaders(context, resource), 'content-type': 'text/turtle' });
      }
      const response = await readContent(context, content, aspect === 'description' ?
        auxiliaryHeaders(context, resource) :
        {
          'link': linkHeader(context, resource),
          'last-modified': new Date(record.modified).toUTCString(),
          ...isJson(content.contentType) ? { 'accept-patch': JSON_PATCH } : {},
        }, aspect === 'root' ? record.modified : undefined);
      if (response) {
        return response;
      }
      // The bytes were replaced after the record was read, so there is a newer record now
    }
    throw new Error('The content of a resource is missing in the object store.');
  }

  const auxiliaryHeaders = (context: Context, resource: Resource): Record<string, string> =>
    ({ link: `<${context.storage.uri}>; rel="${LWS}storage", <${resource.uri}>; rel="about"` });

  async function create(context: Context, path: string): Promise<Response> {
    const { request } = context;
    const { root, resource: parent } = await resolve(context, path);
    const given = parseLinkHeader(request.headers.get('link') ?? '', parent.uri);
    // The new resource is not known yet, so links without an anchor are read as if they were about its container
    const kinds = new Set(given.filter(({ rel, anchor }): boolean => rel === 'type' && anchor === undefined)
      .map(({ href }): string => href).filter((href): boolean => href.startsWith(LWS)));
    const isContainer = kinds.has(baseType(true));
    if (isContainer && kinds.has(baseType(false))) {
      throw new HttpError(400, 'A resource is either a container or a data resource.');
    }
    if (given.some(({ rel, anchor }): boolean => anchor === undefined && [ 'linkset', 'describedby', 'up', `${LWS}storage` ].includes(rel))) {
      throw new HttpError(400, 'The server chooses the linkset, describedby, up and storage links.');
    }
    const client = readClientLinks(given, {
      uri: parent.uri, linkset: '', description: '', storage: '', isContainer,
    });
    const contentType = isContainer ? undefined : mediaType(request) ?? 'application/octet-stream';
    await demand(context, {
      ...query(context, 'create', { ...parent, record: { ...client, kind: isContainer ? 'container' : 'data' }}, contentType),
    });
    if (parent.record.kind !== 'container') {
      throw methodNotAllowed('data');
    }
    if (isContainer) {
      await request.body?.cancel();
    }
    const container = parent as Resource<ContainerRecord>;
    const hint = nameFrom(request.headers.get('slug'), isContainer);
    let name = hint ?? `${crypto.randomUUID()}${isContainer ? '/' : ''}`;
    const address = { partition: `in|${container.record.id}`, key: name };
    const content = contentType === undefined ?
      undefined :
      await repository.write(address, requestBody(request, maxBytes), contentType, maxBytes);
    const record = content ? newData(client, content) : newContainer(client);
    try {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const created = await repository.create(root, container, name, record);
        if (created === 'gone') {
          throw new HttpError(409, 'The container is being deleted.');
        }
        if (created) {
          return new Response(null, { status: 201, headers: {
            location: created.uri,
            link: linkHeader(context, created),
            ...content ? { etag: tag(content.version) } : {},
          }});
        }
        name = withSuffix(name);
        if (content) {
          await repository.readdress({ ...address, key: name }, content);
        }
      }
      throw new HttpError(409, 'The name is taken.');
    } catch (error: unknown) {
      if (content && isExpected(error)) {
        await repository.discard(content.object);
      }
      throw error;
    }
  }

  /** Access to change a resource is needed for both its old and its new form, because grants can depend on either. */
  function modifications(context: Context, resource: Resource, next: { contentType?: string; types?: string[] }): AccessQuery[] {
    const { record } = resource;
    return [
      query(context, 'modify', resource, formatOf(record)),
      query(
        context, 'modify',
        { ...resource, record: { kind: record.kind, types: next.types ?? record.types }},
        next.contentType ?? formatOf(record),
      ),
    ];
  }

  async function replaceContent(context: Context, aspect: 'root' | 'description', path: string): Promise<Response> {
    const { request } = context;
    const isPatch = request.method === 'PATCH';
    let written: Content | undefined;
    let patch: unknown;
    try {
      const updated = await change(context, path, async(resource) => {
        const { record } = resource;
        const contentType = mediaType(request);
        if (aspect === 'root' && record.kind === 'container') {
          await demand(context, query(context, 'modify', resource));
          throw methodNotAllowed('container');
        }
        const old = aspect === 'description' ? record.description : (record as DataRecord).content;
        await demand(context, ...modifications(context, resource, {
          contentType: aspect === 'root' && !isPatch ? contentType : undefined,
        }));
        precondition(context, tag(old?.version ?? record.id), aspect === 'root' ? record.modified : undefined);
        if (isPatch) {
          if (contentType !== JSON_PATCH || aspect === 'description' || !isJson(old!.contentType)) {
            const isTarget = aspect === 'root' && isJson(old!.contentType);
            throw new HttpError(415, 'Only JSON resources can be patched, and only with JSON Patch.', isTarget ? { 'accept-patch': JSON_PATCH } : {});
          }
          patch ??= await readJson(request);
          if (old!.size > MAX_DOCUMENT) {
            throw new HttpError(413, 'The resource is too large to patch. Replace it instead.');
          }
          const current = await repository.read(old!);
          // If the bytes are gone, there is a newer record, and the update below fails
          const result = current ? applyJsonPatch(parseJson(await new Response(current as BodyInit).text(), 409), patch) : null;
          if (written) {
            await repository.discard(written.object);
          }
          const text = JSON.stringify(result);
          written = await repository.write(resource.address, new Response(text).body!, old!.contentType, maxBytes);
        } else if (!written) {
          if (contentType === undefined) {
            throw new HttpError(400, 'A Content-Type is required.');
          }
          if (aspect === 'description') {
            const text = await readTurtle(request, resource.uri);
            written = await repository.write(resource.address, new Response(text).body!, 'text/turtle', MAX_DOCUMENT);
          } else {
            written = await repository.write(resource.address, requestBody(request, maxBytes), contentType, maxBytes);
          }
        }
        return aspect === 'description' ?
          { description: written } :
          { content: written, modified: new Date().toISOString() };
      });
      return new Response(null, { status: 204, headers: {
        etag: tag(written!.version),
        link: aspect === 'root' ? linkHeader(context, updated) : auxiliaryHeaders(context, updated).link!,
      }});
    } catch (error: unknown) {
      if (written && isExpected(error)) {
        await repository.discard((written as Content).object);
      }
      throw error;
    }
  }

  async function replaceLinks(context: Context, path: string): Promise<Response> {
    const { request } = context;
    const isPatch = request.method === 'PATCH';
    let input: unknown;
    const updated = await change(context, path, async(resource) => {
      const { record } = resource;
      await demand(context, query(context, 'modify', resource, formatOf(record)));
      precondition(context, tag(record.linksVersion));
      const type = mediaType(request);
      if (type !== (isPatch ? JSON_PATCH : LINKSET_TYPE)) {
        throw new HttpError(415, `Use ${isPatch ? JSON_PATCH : LINKSET_TYPE}.`, { 'accept-patch': JSON_PATCH });
      }
      input ??= await readJson(request);
      const server = links(context, resource);
      const next: ClientLinks = isPatch ?
        readLinkset(applyJsonPatch(toLinkset(record, server), input), server, true) :
        readLinkset(input, server, false);
      if (JSON.stringify(next.types) !== JSON.stringify(record.types)) {
        await demand(context, ...modifications(context, resource, { types: next.types }));
      }
      return { ...next, linksVersion: crypto.randomUUID(), modified: new Date().toISOString() };
    });
    return new Response(null, { status: 204, headers: { ...auxiliaryHeaders(context, updated), etag: tag(updated.record.linksVersion) }});
  }

  async function remove(context: Context, path: string): Promise<Response> {
    const { request } = context;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const { resource } = await resolve(context, path);
      const { record, ancestors } = resource;
      await demand(context, query(context, 'delete', resource, formatOf(record)));
      if (ancestors.length === 0) {
        throw methodNotAllowed('storage root');
      }
      const recursive = record.kind === 'container' && request.headers.get('depth')?.trim().toLowerCase() === 'infinity';
      if (recursive && !isController(context)) {
        // A grant may not cover everything in the container, and that can change while it is being checked
        throw new HttpError(403, 'Only a controller of the storage can delete a container with its content.');
      }
      if (record.kind === 'data') {
        precondition(context, tag(record.content.version), record.modified);
      } else if (request.headers.has('if-match') || request.headers.has('if-none-match')) {
        const head = await readContainer({ ...context, request: new Request(request.url, { headers: {}}) }, resource as Resource<ContainerRecord>);
        precondition(context, head.headers.get('etag')!);
      }
      const outcome = await repository.delete(resource, recursive);
      if (outcome === 'not-empty') {
        throw new HttpError(409, 'The container is not empty.');
      }
      if (outcome === 'done') {
        return new Response(null, { status: 204 });
      }
    }
    throw new HttpError(409, 'The resource is being changed by others. Try again.');
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const metadata = /^\/\.well-known\/oauth-protected-resource(\/.*)?$/u.exec(url.pathname);
    const storage = await directory.find(metadata ? `${url.origin}${metadata[1] ?? '/'}` : request.url);
    if (!storage) {
      return problem(404, 'There is no such storage.');
    }
    const tokens = tokensFor(storage);
    if (metadata) {
      return tokens.metadata(request)!;
    }
    const base = storage.uri.endsWith('/') ? storage.uri : `${storage.uri}/`;
    const context: Context = { request, url, storage, base, tokens, caller: await tokens.authenticate(request) };
    const location = `${url.origin}${url.pathname}`;
    const { method } = request;
    if (location === storage.uri) {
      if (method !== 'GET' && method !== 'HEAD') {
        throw methodNotAllowed('description');
      }
      return describe(context);
    }
    const [ , aspect, path ] = /^(root|linkset|description)\/(.*)$/su.exec(location.startsWith(base) ? location.slice(base.length) : '') ?? [];
    const isPage = aspect === 'root' && [ 'GET', 'HEAD' ].includes(method) && [ ...url.searchParams.keys() ].join() === 'after';
    if (aspect === undefined || path === undefined || (url.search && !isPage)) {
      throw context.caller ? new HttpError(404, 'There is no such resource.') : denied(context);
    }
    switch (method) {
      case 'GET':
      case 'HEAD': return read(context, aspect as Aspect, path);
      case 'PUT':
      case 'PATCH': return aspect === 'linkset' ? replaceLinks(context, path) : replaceContent(context, aspect as 'root' | 'description', path);
      case 'POST':
        if (aspect === 'root') {
          return create(context, path);
        }
        throw methodNotAllowed('auxiliary');
      case 'DELETE':
        if (aspect === 'root') {
          return remove(context, path);
        }
        throw methodNotAllowed('auxiliary');
      default: throw methodNotAllowed('data');
    }
  }

  async function handler(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return finish(new Response(null, { status: 204 }));
    }
    let response: Response;
    try {
      response = await route(request);
    } catch (error: unknown) {
      response = toResponse(error) ?? problem(500, 'Internal server error');
      if (response.status === 500) {
        options.onError?.(error);
      }
    }
    if (request.method === 'HEAD' && response.body) {
      await response.body.cancel();
      response = new Response(null, response);
    }
    return finish(response);
  }

  return { handler, sweep: async(maxUploadMs) => repository.sweep(maxUploadMs) };
}

/** Headers for every response. */
function finish(response: Response): Response {
  const { headers } = response;
  if (!headers.has('cache-control')) {
    // Caches may keep a copy, but have to ask every time, so that access can be checked
    headers.set('cache-control', 'private, no-cache');
  }
  // Content comes from users, so a browser must not run it as if this server wrote it
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-security-policy', 'default-src \'none\'; sandbox');
  // Any web application may call this server. That is safe, because access depends on a token and not on cookies
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-allow-methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set(
    'access-control-allow-headers',
    'accept, authorization, content-type, depth, if-match, if-modified-since, if-none-match, if-range, if-unmodified-since, link, prefer, range, slug',
  );
  headers.set(
    'access-control-expose-headers',
    'accept-patch, accept-ranges, allow, content-length, content-range, etag, last-modified, link, location, www-authenticate',
  );
  headers.set('access-control-max-age', '3600');
  return response;
}

function problem(status: number, detail: string, headers: Record<string, string> = {}): Response {
  return json(
    { type: 'about:blank', status, detail },
    { status, headers: { ...headers, 'content-type': 'application/problem+json', 'cache-control': 'no-store' }},
  );
}

function toResponse(error: unknown): Response | undefined {
  if (error instanceof UnauthorizedError) {
    return error.response;
  }
  if (error instanceof HttpError) {
    return problem(error.status, error.message, error.headers);
  }
  if (error instanceof LinkError) {
    return problem(error.kind === 'managed' ? 409 : 400, error.message);
  }
  if (error instanceof JsonPatchError) {
    return problem(error.kind === 'conflict' ? 409 : 400, error.message);
  }
  return error instanceof ContentTooLargeError ? problem(413, 'The content is too large.') : undefined;
}

/**
 * Whether an error was raised by this server before anything was changed. After any other error, such as a timeout,
 * a record may refer to the new bytes, so only the sweep can tell whether they can be removed.
 */
const isExpected = (error: unknown): boolean => toResponse(error) !== undefined;

function methodNotAllowed(kind: 'container' | 'data' | 'storage root' | 'auxiliary' | 'description'): HttpError {
  const allow = {
    'container': 'GET, HEAD, POST, DELETE',
    'data': 'GET, HEAD, PUT, PATCH, DELETE',
    'storage root': 'GET, HEAD, POST',
    'auxiliary': 'GET, HEAD, PUT, PATCH',
    'description': 'GET, HEAD',
  }[kind];
  return new HttpError(405, 'The method is not supported for this resource.', { allow });
}

const tag = (version: string): string => `"${version}"`;

async function hashTag(...parts: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\n')));
  return tag(Buffer.from(digest).toString('base64url'));
}

/** Whether a list of entity tags includes one. If-Match needs a strong comparison, which weak tags never pass. */
function lists(header: string, etag: string, strong: boolean): boolean {
  return header.trim() === '*' || header.split(',').some((entry): boolean =>
    (strong ? entry.trim() : entry.trim().replace(/^W\//u, '')) === etag);
}

/**
 * Whether a resource changed after the date in a header. Dates in HTTP have no fractions of a second, so a change
 * in the same second is not seen. Returns undefined without a date to compare.
 */
function changedAfter(header: string | null, modified: string | undefined): boolean | undefined {
  // The oldest of the three date formats does not name its time zone, which is always GMT
  const date = header === null ? Number.NaN : Date.parse(header.endsWith('GMT') ? header : `${header} GMT`);
  return modified === undefined || Number.isNaN(date) ? undefined : Math.floor(Date.parse(modified) / 1000) * 1000 > date;
}

/** Whether If-Match or If-Unmodified-Since stops a request. A date only counts if there is no entity tag. */
function hasChanged({ headers }: Request, etag: string, modified?: string): boolean {
  const match = headers.get('if-match');
  return match === null ? changedAfter(headers.get('if-unmodified-since'), modified) === true : !lists(match, etag, true);
}

/** Whether the client already has the current state, by If-None-Match or If-Modified-Since. */
function isNotModified({ headers }: Request, etag: string, modified?: string): boolean {
  const none = headers.get('if-none-match');
  return none === null ? changedAfter(headers.get('if-modified-since'), modified) === false : lists(none, etag, false);
}

function document(request: Request, body: string, etag: string, headers: Record<string, string>): Response {
  return isNotModified(request, etag) ?
    new Response(null, { status: 304, headers: { ...headers, etag }}) :
    new Response(body, { headers: { ...headers, etag, 'content-length': `${Buffer.byteLength(body)}` }});
}

/** Reads one byte range. Anything else, such as several ranges, is ignored, which HTTP allows. */
export function parseRange(header: string | null, size: number): ByteRange | 'unsatisfiable' | undefined {
  const [ , first, last ] = /^bytes=(\d{0,15})-(\d{0,15})$/iu.exec(header?.replaceAll(' ', '') ?? '') ?? [];
  if (first === undefined || (!first && !last) || (first && last && Number(first) > Number(last))) {
    return undefined;
  }
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return start > end ? 'unsatisfiable' : { start, end };
}

function mediaType(request: Request): string | undefined {
  if (request.headers.has('content-encoding')) {
    throw new HttpError(415, 'Content must be sent without a Content-Encoding.');
  }
  const value = request.headers.get('content-type')?.trim();
  if (value === undefined) {
    return undefined;
  }
  if (value.length > 200 || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:\s*;\s*[\w!#$&^.+-]+=(?:[\w!#$&^.+-]+|"[\x20\x21\x23-\x5B\x5D-\x7E]*"))*$/u.test(value)) {
    throw new HttpError(400, 'The Content-Type is not valid.');
  }
  return value;
}

const isJson = (contentType: string): boolean => /^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/iu.test(contentType);

function requestBody(request: Request, maxBytes: number): Bytes {
  if (Number(request.headers.get('content-length')) > maxBytes) {
    throw new ContentTooLargeError();
  }
  return (request.body ?? new Blob([]).stream()) as Bytes;
}

async function readText(request: Request): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of requestBody(request, MAX_DOCUMENT) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_DOCUMENT) {
      throw new ContentTooLargeError();
    }
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, 'The content must be UTF-8.');
  }
}

function parseJson(text: string, status: number): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(status, 'The content is not valid JSON.');
  }
}

const readJson = async(request: Request): Promise<unknown> => parseJson(await readText(request), 400);

async function readTurtle(request: Request, baseIRI: string): Promise<string> {
  if (mediaType(request)?.split(';')[0]!.trim().toLowerCase() !== 'text/turtle') {
    throw new HttpError(415, 'Descriptions must be text/turtle.');
  }
  const text = await readText(request);
  try {
    new Parser({ baseIRI, format: 'text/turtle' }).parse(text);
  } catch {
    throw new HttpError(400, 'The content is not valid Turtle.');
  }
  return text;
}

/** Makes a path segment from a client's suggestion for a name, which may be percent-encoded (RFC 5023). */
export function nameFrom(slug: string | null, isContainer: boolean): string | undefined {
  let text = slug ?? '';
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not encoded, so it is used as it is
  }
  // Without lone surrogates, because those are not letters, and cut between characters
  const name = encodeURIComponent([ ...text.normalize('NFC').replaceAll(/[^\p{L}\p{N}._~-]+/gu, '-') ].slice(0, 60).join('')
    .replaceAll(/^[-.]+|[-.]+$/gu, ''));
  return name ? `${name}${isContainer ? '/' : ''}` : undefined;
}

/** Changes a name that is taken: `notes.txt` becomes `notes-1a2b3c4d.txt`. */
function withSuffix(name: string): string {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [ , stem, end ] = /^(.+?)(\.[^./]+|\/)?$/u.exec(name)!;
  return `${stem}-${suffix}${end ?? ''}`;
}
