import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { permits } from '@lws-components/access-grants';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenarios } from '../../access-grants/test/scenarios.js';
import { OpaEnforcement, toOpaData, toOpaInput } from '../src/index.js';

const IMAGE = 'openpolicyagent/opa:latest';
const NAME = 'lws-components-opa-test';
const URL_BASE = 'http://127.0.0.1:18181';
const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' });

/** Needs Docker: run with `npm run test:live`. */
describe.runIf(process.env.LIVE)('a real OPA server', () => {
  const opa = new OpaEnforcement({ url: URL_BASE });

  beforeAll(async() => {
    const policy = fileURLToPath(new URL('../policy', import.meta.url));
    docker('run', '-d', '--rm', '--name', NAME, '-p', '127.0.0.1:18181:8181', '-v', `${policy}:/policy:ro`, IMAGE,
      'run', '--server', '--addr', '0.0.0.0:8181', '/policy/lws.rego');
    for (let i = 0; i < 50; i++) {
      if (await fetch(`${URL_BASE}/health`).then((r) => r.ok, () => false)) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(docker('logs', NAME));
  });
  afterAll(() => void docker('rm', '-f', NAME));

  it('decides like the reference for 2000 generated cases', async() => {
    let allowed = 0;
    for (const [ i, { grant, query }] of scenarios(2000).entries()) {
      const id = `https://access.example/grant/${i}`;
      await opa.apply(id, grant);
      const expected = grant.permissions.some((permission) => permits(permission, query));
      expect(await opa.isAllowed(query), JSON.stringify({ data: toOpaData(grant), input: toOpaInput(query) })).toBe(expected);
      allowed += Number(expected);
      await opa.revoke(id);
    }
    expect(allowed).toBeGreaterThan(150);
  });

  it('denies after a revocation, which can be repeated', async() => {
    const found = scenarios(200).find(({ grant, query }) => grant.permissions.some((p) => permits(p, query)))!;
    await opa.apply('g', found.grant);
    expect(await opa.isAllowed(found.query)).toBe(true);
    await opa.revoke('g');
    await opa.revoke('g');
    expect(await opa.isAllowed(found.query)).toBe(false);
  });
});
