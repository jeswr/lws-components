import { readFileSync } from 'node:fs';
import * as cedar from '@cedar-policy/cedar-wasm/nodejs';
import { expect, it } from 'vitest';
import { CEDAR_SCHEMA } from '../../../packages/policy-cedar/src/index.js';

it('gives Verified Permissions the schema that the policies are written for', () => {
  const result = cedar.schemaToJson(CEDAR_SCHEMA);
  if (result.type !== 'success') {
    throw new Error('The schema is not valid.');
  }
  // The JSON form names built-in types in a way that older Cedar versions do not know
  const expected = JSON.parse(JSON.stringify(result.json)
    .replaceAll(/"type":"EntityOrCommon","name":"(String|Long)"/gu, '"type":"$1"')) as unknown;
  expect(JSON.parse(readFileSync(new URL('../cedar.schema.json', import.meta.url), 'utf8'))).toEqual(expected);
});
