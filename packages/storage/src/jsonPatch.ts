/** The patch is not valid, or can not be applied to the document. */
export class JsonPatchError extends Error {
  public constructor(message: string, public readonly kind: 'invalid' | 'conflict') {
    super(message);
    this.name = 'JsonPatchError';
  }
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const invalid = (message: string): JsonPatchError => new JsonPatchError(message, 'invalid');
const conflict = (message: string): JsonPatchError => new JsonPatchError(message, 'conflict');

function parsePointer(pointer: unknown): string[] {
  if (typeof pointer !== 'string' || (pointer !== '' && !pointer.startsWith('/')) || /~(?![01])/u.test(pointer)) {
    throw invalid('A path is not a JSON Pointer.');
  }
  return pointer.split('/').slice(1).map((token): string => token.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function arrayIndex(token: string, last: number): number {
  if (!/^(?:0|[1-9]\d*)$/u.test(token) || Number(token) > last) {
    throw conflict(`There is no array position ${token}.`);
  }
  return Number(token);
}

function get(document: Json, path: readonly string[]): Json {
  let value = document;
  for (const token of path) {
    if (Array.isArray(value)) {
      value = value[arrayIndex(token, value.length - 1)]!;
    } else if (typeof value === 'object' && value !== null && Object.hasOwn(value, token)) {
      value = value[token]!;
    } else {
      throw conflict('A path does not exist.');
    }
  }
  return value;
}

/** Sets an own property. Plain assignment would change the prototype for the name `__proto__`. */
function setMember(object: { [key: string]: Json }, name: string, value: Json): void {
  Object.defineProperty(object, name, { value, enumerable: true, configurable: true, writable: true });
}

function add(document: Json, path: readonly string[], value: Json): Json {
  if (path.length === 0) {
    return value;
  }
  const parent = get(document, path.slice(0, -1));
  const token = path.at(-1)!;
  if (Array.isArray(parent)) {
    parent.splice(token === '-' ? parent.length : arrayIndex(token, parent.length), 0, value);
  } else if (typeof parent === 'object' && parent !== null) {
    setMember(parent, token, value);
  } else {
    throw conflict('A path does not exist.');
  }
  return document;
}

function remove(document: Json, path: readonly string[]): Json {
  get(document, path);
  if (path.length === 0) {
    return null;
  }
  const parent = get(document, path.slice(0, -1)) as Json[] | { [key: string]: Json };
  if (Array.isArray(parent)) {
    parent.splice(Number(path.at(-1)), 1);
  } else {
    delete parent[path.at(-1)!];
  }
  return document;
}

function equal(a: Json, b: Json): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i): boolean => equal(item, b[i]!));
  }
  if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
      keys.every((key): boolean => Object.hasOwn(b, key) && equal(a[key]!, b[key]!));
  }
  return a === b;
}

/** Applies a JSON Patch (RFC 6902). The document is not changed: the result is a new one. */
export function applyJsonPatch(document: unknown, patch: unknown, maxOperations = 1000): unknown {
  if (!Array.isArray(patch) || patch.length > maxOperations) {
    throw invalid(`A patch must be a list of at most ${maxOperations} operations.`);
  }
  let result = structuredClone(document) as Json;
  for (const operation of patch as unknown[]) {
    if (typeof operation !== 'object' || operation === null || Array.isArray(operation)) {
      throw invalid('An operation must be an object.');
    }
    const { op, path: pointer, from, value } = operation as Record<string, unknown>;
    const path = parsePointer(pointer);
    if ([ 'add', 'replace', 'test' ].includes(op as string) && !Object.hasOwn(operation, 'value')) {
      throw invalid(`The operation ${String(op)} needs a value.`);
    }
    switch (op) {
      case 'add':
        result = add(result, path, structuredClone(value) as Json);
        break;
      case 'remove':
        result = remove(result, path);
        break;
      case 'replace':
        get(result, path);
        result = path.length === 0 ? structuredClone(value) as Json : add(remove(result, path), path, structuredClone(value) as Json);
        break;
      case 'move': {
        const source = parsePointer(from);
        if (path.length > source.length && source.every((token, i): boolean => token === path[i])) {
          throw conflict('A value can not be moved into itself.');
        }
        const moved = get(result, source);
        if (path.length !== source.length || !source.every((token, i): boolean => token === path[i])) {
          result = add(remove(result, source), path, moved);
        }
        break;
      }
      case 'copy':
        result = add(result, path, structuredClone(get(result, parsePointer(from))));
        break;
      case 'test':
        if (!equal(get(result, path), value as Json)) {
          throw conflict('A test failed.');
        }
        break;
      default:
        throw invalid('An operation is not known.');
    }
  }
  return result;
}
