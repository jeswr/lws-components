export const LWS = 'https://www.w3.org/ns/lws#';
export const LINKSET_TYPE = 'application/linkset+json';

/** A link that a client added. The anchor is the resource itself if it is absent. */
export interface UserLink {
  rel: string;
  href: string;
  anchor?: string;
  attributes?: Record<string, string>;
}

/** Everything about the links of a resource that the server decides. */
export interface ManagedLinks {
  uri: string;
  linkset: string;
  description: string;
  storage: string;
  /** Absent for the storage root. */
  parent?: string;
  isContainer: boolean;
}

/** The links do not have the right form, or change something that the server manages. */
export class LinkError extends Error {
  public constructor(message: string, public readonly kind: 'invalid' | 'managed') {
    super(message);
    this.name = 'LinkError';
  }
}

const STORAGE_REL = `${LWS}storage`;
const TOKEN = /^[\w!#$%&'*+.^`|~-]+$/u;
/** Printable ASCII without quotes and backslashes, so that every link can be sent as a header as it is. */
const SAFE_VALUE = /^[\x20\x21\x23-\x5B\x5D-\x7E]{0,1000}$/u;
const MAX_LINKS = 32;
/** All links are sent as headers, and servers and clients commonly limit those to 8 KB. */
const MAX_LENGTH = 4096;

const invalid = (message: string): LinkError => new LinkError(message, 'invalid');
const managed = (message: string): LinkError => new LinkError(message, 'managed');

export const baseType = (isContainer: boolean): string => `${LWS}${isContainer ? 'Container' : 'DataResource'}`;

function absolute(reference: unknown, base: string): string {
  const url = typeof reference === 'string' && !/[<>"\\\s]/u.test(reference) ? URL.parse(reference, base) : null;
  if (!url) {
    throw invalid('A link does not have a valid target or anchor.');
  }
  return url.href;
}

function relation(rel: unknown): string {
  if (typeof rel !== 'string') {
    throw invalid('A link has no relation type.');
  }
  const name = rel.includes(':') ? rel : rel.toLowerCase();
  if (!/^[a-z][a-z\d.-]*$/u.test(name) && !/^[a-z][a-z\d+.-]*:[\x21\x23-\x3B\x3D\x3F-\x5B\x5D-\x7E]+$/iu.test(name)) {
    throw invalid('A relation type must be a registered name or a URI.');
  }
  return name;
}

/** Splits text at a separator, except inside `"…"` and `<…>`. */
function split(text: string, separator: string): string[] {
  const parts: string[] = [];
  let part = '';
  let end = '';
  for (let i = 0; i < text.length; i++) {
    const character = text[i]!;
    if (end === '"' && character === '\\') {
      part += character + (text[++i] ?? '');
      continue;
    }
    if (end) {
      end = character === end ? '' : end;
    } else if (character === '"' || character === '<') {
      end = character === '"' ? '"' : '>';
    } else if (character === separator) {
      parts.push(part);
      part = '';
      continue;
    }
    part += character;
  }
  if (end) {
    throw invalid('The Link header is not complete.');
  }
  return [ ...parts, part ].map((entry): string => entry.trim()).filter(Boolean);
}

/** Reads a Link header (RFC 8288). A link with several relation types becomes several links. */
export function parseLinkHeader(header: string, base: string): UserLink[] {
  return split(header, ',').flatMap((text): UserLink[] => {
    const [ target, ...parameters ] = split(text, ';');
    const href = /^<([^>]*)>$/u.exec(target!)?.[1];
    if (href === undefined) {
      throw invalid('The Link header does not have the right form.');
    }
    const attributes: Record<string, string> = {};
    for (const parameter of parameters) {
      const [ , name, quoted, plain ] = /^([^\s=]+)\s*(?:=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"]*)))?$/su.exec(parameter) ?? [];
      if (!name || !TOKEN.test(name)) {
        throw invalid('The Link header does not have the right form.');
      }
      // The first occurrence counts
      if (!Object.hasOwn(attributes, name.toLowerCase())) {
        attributes[name.toLowerCase()] = quoted?.replaceAll(/\\(.)/gsu, '$1') ?? plain ?? '';
      }
    }
    const { rel, anchor, ...others } = attributes;
    return (rel ?? '').split(/\s+/u).filter(Boolean).map((name): UserLink =>
      userLink(name, href, anchor, others, base));
  });
}

function userLink(rel: unknown, href: unknown, anchor: unknown, attributes: Record<string, string>, base: string): UserLink {
  for (const [ name, value ] of Object.entries(attributes)) {
    if (!TOKEN.test(name) || !SAFE_VALUE.test(value) || [ 'rel', 'anchor' ].includes(name)) {
      throw invalid(`The link attribute ${name} is not supported.`);
    }
  }
  const target = anchor === undefined ? undefined : absolute(anchor, base);
  return {
    rel: relation(rel),
    href: absolute(href, base),
    ...target === undefined || target === base ? {} : { anchor: target },
    ...Object.keys(attributes).length > 0 ? { attributes } : {},
  };
}

/** Relations with exactly one target, which only the server chooses. */
function managedTargets(links: ManagedLinks): Record<string, string | undefined> {
  return {
    linkset: links.linkset,
    describedby: links.description,
    [STORAGE_REL]: links.storage,
    up: links.parent,
  };
}

export interface ClientLinks { types: string[]; links: UserLink[] }

/**
 * Separates what a client may choose from what the server manages.
 * Repeating a managed link is fine. Another value for it is an error, as LWS requires.
 */
export function readClientLinks(all: readonly UserLink[], server: ManagedLinks): ClientLinks {
  const targets = managedTargets(server);
  const types = new Set<string>();
  const links = new Map<string, UserLink>();
  for (const link of all) {
    if (Object.hasOwn(targets, link.rel)) {
      if (link.anchor !== undefined || link.href !== targets[link.rel]) {
        throw managed(`The server manages the ${link.rel} link.`);
      }
    } else if (link.rel === 'type' && link.anchor === undefined) {
      if (link.href !== baseType(server.isContainer)) {
        // These would contradict what the server knows about the resource
        if (link.href.startsWith(LWS)) {
          throw managed('The server manages the types of the LWS vocabulary.');
        }
        types.add(link.href);
      }
    } else {
      links.set(JSON.stringify(link), link);
    }
  }
  const result = { types: [ ...types ], links: [ ...links.values() ]};
  if (types.size + links.size > MAX_LINKS || JSON.stringify(result).length > MAX_LENGTH) {
    throw invalid(`A resource can have at most ${MAX_LINKS} links, with a total of ${MAX_LENGTH} characters.`);
  }
  return result;
}

function allLinks({ types, links }: ClientLinks, server: ManagedLinks): UserLink[] {
  return [
    { rel: 'linkset', href: server.linkset, attributes: { type: LINKSET_TYPE }},
    { rel: 'describedby', href: server.description, attributes: { type: 'text/turtle' }},
    { rel: STORAGE_REL, href: server.storage },
    ...server.parent === undefined ? [] : [{ rel: 'up', href: server.parent }],
    ...[ baseType(server.isContainer), ...types ].map((href): UserLink => ({ rel: 'type', href })),
    ...links,
  ];
}

export function toLinkHeader(client: ClientLinks, server: ManagedLinks): string {
  return allLinks(client, server).map(({ rel, href, anchor, attributes }): string => [
    `<${href}>`, `rel="${rel}"`,
    ...anchor === undefined ? [] : [ `anchor="${anchor}"` ],
    ...Object.entries(attributes ?? {}).map(([ name, value ]): string => `${name}="${value}"`),
  ].join('; ')).join(', ');
}

type LinkContext = Record<string, unknown> & { anchor: string };

/** The linkset document (RFC 9264) of a resource. */
export function toLinkset(client: ClientLinks, server: ManagedLinks): { linkset: LinkContext[] } {
  const contexts = new Map<string, LinkContext>();
  for (const { rel, href, anchor = server.uri, attributes } of allLinks(client, server)) {
    const context = contexts.get(anchor) ?? { anchor };
    contexts.set(anchor, context);
    ((context[rel] ??= []) as object[]).push({ href, ...attributes });
  }
  return { linkset: [ ...contexts.values() ]};
}

/**
 * Reads a linkset document that a client sent.
 * With `complete`, links that the server manages must be present, so that a patch can not remove them.
 */
export function readLinkset(document: unknown, server: ManagedLinks, complete: boolean): ClientLinks {
  const contexts = (document as { linkset?: unknown } | null)?.linkset;
  if (!Array.isArray(contexts)) {
    throw invalid('The document must have a linkset member with a list.');
  }
  const links = contexts.flatMap((context: unknown): UserLink[] => {
    const { anchor, ...relations } = Object(context) as Record<string, unknown>;
    if (typeof anchor !== 'string') {
      throw invalid('Every link context must have an anchor.');
    }
    return Object.entries(relations).flatMap(([ rel, targets ]): UserLink[] => {
      if (!Array.isArray(targets)) {
        throw invalid('A relation must have a list of targets.');
      }
      return targets.map((target: unknown): UserLink => {
        const { href, ...attributes } = Object(target) as Record<string, unknown>;
        if (!Object.values(attributes).every((value): boolean => typeof value === 'string')) {
          throw invalid('Link attributes with several values are not supported.');
        }
        return userLink(rel, href, absolute(anchor, server.uri), attributes as Record<string, string>, server.uri);
      });
    });
  });
  const client = readClientLinks(links, server);
  if (complete) {
    const count = (rel: string, href: string): number =>
      links.filter((link): boolean => link.rel === rel && link.href === href && link.anchor === undefined).length;
    for (const [ rel, href ] of [ ...Object.entries(managedTargets(server)), [ 'type', baseType(server.isContainer) ]]) {
      if (href !== undefined && count(rel!, href) !== 1) {
        throw managed(`The ${rel} link must stay.`);
      }
    }
  }
  return client;
}
