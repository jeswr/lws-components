import { createSign, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JWK } from 'jose';
import { importJWK, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  createLocalSigner, createRemoteSigner, createSafeFetchJson, generatePrivateJwk, isPublicAddress, isWithin,
  IssuerKeys, json, parseHttpUrl, toLambdaHandler, toNodeListener,
} from '../src/index.js';

describe('isWithin', () => {
  const realm = 'https://a.example/storage_1';
  it.each([ realm, `${realm}/`, `${realm}/x/y`, `${realm}/x?q=1` ])('accepts %s', (url) => {
    expect(isWithin(realm, url)).toBe(true);
  });
  it.each([
    'https://a.example/storage_10', 'https://a.example/', 'http://a.example/storage_1/x', 'https://b.example/storage_1/x',
    'https://a.example/storage_1/../storage_2', 'https://a.example/storage_1/%2e%2e/storage_2',
    'https://a.example/storage_1/..%2fstorage_2', 'https://a.example/storage_1/..%5Cstorage_2',
    'https://a.example@evil.example/storage_1/x', 'https://a.example/storage_1/x#y', 'storage_1', '',
  ])('refuses %s', (url) => {
    expect(isWithin(realm, url)).toBe(false);
  });
});

describe('parseHttpUrl', () => {
  it.each([ 'javascript:alert(1)', 'https://a.example/"x', 'https://a.example/\n', 'https://u:p@a.example/', 5, null ])(
    'refuses %j', (value) => expect(parseHttpUrl(value)).toBeUndefined(),
  );
});

describe('isPublicAddress', () => {
  it.each([ '8.8.8.8', '2606:4700:4700::1111' ])('accepts %s', (ip) => expect(isPublicAddress(ip)).toBe(true));
  it.each([
    '127.0.0.1', '10.1.2.3', '169.254.169.254', '172.31.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '255.255.255.255',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fe80::1', 'fd00:ec2::254', '64:ff9b::7f00:1', '2002:7f00:1::', 'x',
  ])('refuses %s', (ip) => expect(isPublicAddress(ip)).toBe(false));
});

describe('createSafeFetchJson', () => {
  const fetchJson = createSafeFetchJson({ timeoutMs: 1000 });
  it.each([
    'http://a.example/', 'https://127.0.0.1/', 'https://[::1]/', 'https://0x7f000001/', 'https://2130706433/',
    'https://169.254.169.254/latest/meta-data/', 'https://localhost/', 'https://u:p@a.example/',
  ])('refuses %s', async(url) => {
    await expect(fetchJson(url)).rejects.toThrow(/Refusing|Only HTTPS/u);
  });
});

describe('IssuerKeys', () => {
  it('fetches again after a rotation, but not more than once per cooldown', async() => {
    const [ first, second ] = await Promise.all([ 1, 2 ].map(async() =>
      createLocalSigner({ alg: 'ES256', privateKey: await generatePrivateJwk() })));
    let keys = first!.publicKeys;
    let fetches = 0;
    let time = 0;
    const resolver = new IssuerKeys({
      metadataPath: '/.well-known/openid-configuration',
      now: () => time,
      fetchJson: async(url) => {
        fetches += 1;
        return url.endsWith('/jwks') ? { keys } : { issuer: 'https://i.example', jwks_uri: 'https://i.example/jwks' };
      },
    });
    await jwtVerify(await first!.sign({}, 'JWT'), resolver.for('https://i.example'));
    keys = second!.publicKeys;
    const rotated = await second!.sign({}, 'JWT');
    await expect(jwtVerify(rotated, resolver.for('https://i.example'))).rejects.toThrow();
    expect(fetches).toBe(2);
    time = 31_000;
    await jwtVerify(rotated, resolver.for('https://i.example'));
    expect(fetches).toBe(4);
  });

  it('refuses metadata of another issuer', async() => {
    const resolver = new IssuerKeys({
      metadataPath: '/.well-known/openid-configuration',
      fetchJson: async() => ({ issuer: 'https://other.example', jwks_uri: 'https://i.example/jwks' }),
    });
    const signer = await createLocalSigner({ alg: 'ES256', privateKey: await generatePrivateJwk() });
    await expect(jwtVerify(await signer.sign({}, 'JWT'), resolver.for('https://i.example'))).rejects.toThrow(/describe/u);
  });
});

describe('signers', () => {
  it('never publishes private key material', async() => {
    for (const alg of [ 'ES256', 'RS256' ]) {
      const signer = await createLocalSigner({ alg, privateKey: await generatePrivateJwk(alg) });
      const names = signer.publicKeys.flatMap((key) => Object.keys(key));
      expect(names.filter((name) => [ 'd', 'p', 'q', 'dp', 'dq', 'qi' ].includes(name))).toEqual([]);
    }
  });

  it('converts the DER signatures of a key service', async() => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const signer = await createRemoteSigner({
      alg: 'ES256',
      publicKey: publicKey.export({ format: 'jwk' }) as JWK,
      ecdsaFormat: 'der',
      signBytes: async(data) => createSign('SHA256').update(data).sign(privateKey),
    });
    const key = await importJWK(signer.publicKeys[0]!, 'ES256');
    // Repeated, because the length of a DER signature varies
    for (let i = 0; i < 300; i++) {
      await jwtVerify(await signer.sign({ i }, 'JWT'), key);
    }
  });
});

describe('adapters', () => {
  const echo = async(request: Request): Promise<Response> =>
    json({ method: request.method, url: request.url, body: await request.text() }, { status: 201 });

  it('runs in Node.js and does not take the origin from the request', async() => {
    const server = createServer(toNodeListener(echo, 'https://public.example')).listen(0);
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}//evil.example/x?y=1`, { method: 'POST', body: 'hi' });
    expect(response.status).toBe(201);
    await expect(response.json()).resolves
      .toEqual({ method: 'POST', url: 'https://public.example//evil.example/x?y=1', body: 'hi' });
    server.close();
  });

  it('runs in Lambda', async() => {
    const result = await toLambdaHandler(echo, 'https://public.example')({
      rawPath: '/token', rawQueryString: '', headers: {}, isBase64Encoded: true,
      body: Buffer.from('a=b').toString('base64'), requestContext: { http: { method: 'POST' }},
    });
    expect(result.statusCode).toBe(201);
    expect(JSON.parse(result.body)).toEqual({ method: 'POST', url: 'https://public.example/token', body: 'a=b' });
  });
});
