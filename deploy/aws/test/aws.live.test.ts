import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { KMSClient } from '@aws-sdk/client-kms';
import { DeleteBucketPolicyCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FetchHandler, FetchJson, LambdaHttpEvent, LambdaHttpResult, Signer } from '@lws-components/common';
import { toLambdaHandler } from '@lws-components/common';
import { StoreEnforcement } from '../../../packages/access-grants/src/index.js';
import type { Table } from '../../../packages/gateway/src/index.js';
import type { ObjectStore } from '../../../packages/storage/src/index.js';
import { accessFromEnvironment, createStorageDirectory, identityFromEnvironment } from '../../../packages/gateway/src/index.js';
import { runScenario } from '../../../packages/gateway/test/scenario.js';
import { testTable } from '../../../packages/gateway/test/tableContract.js';
import { createDynamoTable } from '../src/dynamoTable.js';
import { createKmsSigner } from '../src/kmsSigner.js';
import { createS3ObjectStore } from '../src/s3ObjectStore.js';
import { createStorage } from '../src/storage.js';
import { testObjectStore } from '../../../packages/storage/test/objectStoreContract.js';
import { testStorage } from '../../../packages/storage/test/serverContract.js';

const ENDPOINT = 'http://127.0.0.1:18082';
const CONTAINER = 'lws-moto-test';
const clients = { manager: 'https://manager.example/id', reader: 'https://reader.example/id' };
const PASSWORD = 'Test-password-1';

/**
 * Applies the Terraform module to an emulator of AWS (moto) and runs the services with the settings that the module
 * gave to the Lambda functions. The emulator does not check IAM policies and has no Verified Permissions.
 * Needs Docker and Terraform: run with `npm run bundle -w deploy/aws` and `npm run test:live`.
 */
describe.runIf(process.env.LIVE)('the AWS deployment', () => {
  const env = {
    ...process.env, AWS_ENDPOINT_URL: ENDPOINT, AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test', AWS_REGION: 'eu-west-2',
  };
  let outputs: Record<string, any>;
  let table: Table;
  let send: FetchHandler;
  let fetchJson: FetchJson;
  let bucket: ObjectStore;
  let contentTable: Table;
  let settings: Record<'identity' | 'access' | 'storage', Record<string, string>>;

  const aws = async(target: string, body: object): Promise<any> => {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'x-amz-target': `AWSCognitoIdentityProviderService.${target}`, 'content-type': 'application/x-amz-json-1.1',
        'authorization': 'AWS4-HMAC-SHA256 Credential=test/20260101/eu-west-2/cognito-idp/aws4_request, SignedHeaders=host, Signature=x',
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${target}: ${text}`);
    }
    return text ? JSON.parse(text) : {};
  };

  beforeAll(async() => {
    // For the clients that the storage server creates
    Object.assign(process.env, env);
    execFileSync('docker', [ 'run', '-d', '--rm', '--name', CONTAINER, '-p', '127.0.0.1:18082:5000', 'motoserver/moto:latest' ]);
    for (let i = 0; !await fetch(ENDPOINT).then(() => true, () => false); i++) {
      if (i > 60) {
        throw new Error('The emulator did not start.');
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const directory = join(mkdtempSync(join(tmpdir(), 'lws-aws-')), 'aws');
    cpSync(fileURLToPath(new URL('..', import.meta.url)), directory, {
      recursive: true, filter: (path) => !/node_modules|\.terraform|tfstate|\/dist|\/test$/u.test(path),
    });
    writeFileSync(join(directory, 'terraform.tfvars.json'), JSON.stringify({
      deletion_protection: false,
      applications: Object.fromEntries(Object.entries(clients)
        .map(([ name, uri ]) => [ name, { client_uri: uri, callback_urls: [ `${new URL(uri).origin}/callback` ]}])),
      storages: { 'https://storage.example/configured': { controllers: [ 'https://id.example/x' ]}},
    }));
    // S3 Control puts the account ID in the host name, which does not exist here. As a proxy, the emulator gets the request anyway
    const terraform = (...args: string[]): string =>
      execFileSync(process.env.TERRAFORM ?? 'terraform', args, { cwd: directory, env: { ...env, HTTP_PROXY: ENDPOINT }, encoding: 'utf8', maxBuffer: 1e8 });
    terraform('init', '-no-color');
    terraform('apply', '-auto-approve', '-no-color');
    outputs = Object.fromEntries(Object.entries<any>(JSON.parse(terraform('output', '-json'))).map(([ name, { value }]) => [ name, value ]));
    const { values } = JSON.parse(terraform('show', '-json'));
    settings = Object.fromEntries(values.root_module.resources
      .filter(({ type }: any) => type === 'aws_lambda_function')
      .map(({ index, values: { environment }}: any) => [ index, environment[0].variables ])) as typeof settings;

    const options = { endpoint: ENDPOINT, region: 'eu-west-2', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }};
    table = createDynamoTable(new DynamoDBClient(options), outputs.table_name);
    contentTable = createDynamoTable(new DynamoDBClient(options), outputs.content_table_name);
    const s3 = new S3Client(options);
    bucket = createS3ObjectStore(s3, outputs.bucket_name);
    // The emulator has no TLS, so the bucket policy must refuse everything until it is removed
    await expect(bucket.put('x', new Blob([ 'x' ]).stream(), 'text/plain')).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 }});
    await s3.send(new DeleteBucketPolicyCommand({ Bucket: outputs.bucket_name }));
    const pool = outputs.user_pool_issuer.split('/').at(-1) as string;
    const signer = async(id: string): Promise<Signer> => createKmsSigner(new KMSClient(options), id);
    fetchJson = async(url) => {
      if (url.startsWith(outputs.user_pool_issuer)) {
        return url.endsWith('openid-configuration') ?
          { issuer: outputs.user_pool_issuer, jwks_uri: `${outputs.user_pool_issuer}/.well-known/jwks.json` } :
          (await fetch(`${ENDPOINT}/${pool}/.well-known/jwks.json`)).json();
      }
      return (await send(new Request(url))).json();
    };
    const lambdas: Record<string, (event: LambdaHttpEvent) => Promise<LambdaHttpResult>> = {
      [outputs.identity_origin]: toLambdaHandler(identityFromEnvironment({
        env: settings.identity, table, fetchJson, signer: await signer(settings.identity.SIGNING_KEY_ID!),
      }), outputs.identity_origin),
      [outputs.authorization_server]: toLambdaHandler(accessFromEnvironment({
        env: settings.access, table, fetchJson, signer: await signer(settings.access.SIGNING_KEY_ID!),
        enforcement: (store) => new StoreEnforcement(store),
      }).handler, outputs.authorization_server),
    };
    send = async(request) => {
      const url = new URL(request.url);
      const result = await lambdas[url.origin]!({
        rawPath: url.pathname,
        rawQueryString: url.search.slice(1),
        headers: Object.fromEntries(request.headers),
        body: Buffer.from(await request.arrayBuffer()).toString('base64'),
        isBase64Encoded: true,
        requestContext: { http: { method: request.method }},
      });
      return new Response(result.statusCode === 204 ? null : result.body, { status: result.statusCode, headers: result.headers });
    };
    for (const user of [ 'owner', 'guest' ]) {
      const username = `${user}@example.org`;
      await aws('AdminCreateUser', { UserPoolId: pool, Username: username, MessageAction: 'SUPPRESS' });
      await aws('AdminSetUserPassword', { UserPoolId: pool, Username: username, Password: PASSWORD, Permanent: true });
    }
    // Only for this test: the module does not allow applications to handle passwords
    for (const id of Object.values<string>(outputs.client_ids)) {
      await aws('UpdateUserPoolClient', { UserPoolId: pool, ClientId: id, ExplicitAuthFlows: [ 'ALLOW_ADMIN_USER_PASSWORD_AUTH' ]});
    }
  });
  afterAll(() => void execFileSync('docker', [ 'stop', CONTAINER ]));

  describe('the DynamoDB table', () => testTable(() => table));
  describe('the S3 bucket', () => {
    testObjectStore(() => bucket);

    it('signs URLs that work without credentials', async() => {
      await bucket.put('signed', new Blob([ '0123456789' ]).stream(), 'image/png');
      const url = await bucket.signedUrl!('signed', 60);
      const response = await fetch(url, { headers: { range: 'bytes=2-4' }});
      expect([ response.status, response.headers.get('content-type'), await response.text() ]).toEqual([ 206, 'image/png', '234' ]);
      expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('60');
    });
  });
  describe('storage on S3 and DynamoDB', () => testStorage(() => ({ table: contentTable, objects: bucket })));

  it('has the configured storages', async() => {
    await expect(table.get('storage', 'https://storage.example/configured')).resolves.toEqual({ controllers: [ 'https://id.example/x' ]});
  });

  it('supports the complete scenario with Cognito users', async() => {
    await runScenario({
      identityOrigin: outputs.identity_origin,
      accessOrigin: outputs.authorization_server,
      send,
      table,
      clients,
      idToken: async(user, app) => (await aws('AdminInitiateAuth', {
        UserPoolId: outputs.user_pool_issuer.split('/').at(-1), ClientId: outputs.client_ids[app],
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH', AuthParameters: { USERNAME: `${user}@example.org`, PASSWORD },
      })).AuthenticationResult.IdToken,
      storage: { origin: outputs.storage_origin, server: createStorage(settings.storage, { fetchJson }) },
    });
  });

  it('has a bundle that Lambda can run', async() => {
    const script = `const bundle = await import(${JSON.stringify(new URL('../bundle/handler.mjs', import.meta.url).href)});
      const event = { rawPath: '/jwks', rawQueryString: '', headers: {}, isBase64Encoded: false, requestContext: { http: { method: 'GET' } } };
      const { statusCode, body } = await bundle[process.argv[1]](event);
      console.log(JSON.stringify({ statusCode, ...JSON.parse(body) }));`;
    for (const service of [ 'identity', 'access' ] as const) {
      const output = execFileSync('node', [ '--input-type=module', '-e', script, service ], { env: { ...env, ...settings[service] }, encoding: 'utf8' });
      expect(JSON.parse(output)).toMatchObject({ statusCode: 200, keys: [{ kty: 'RSA', alg: 'RS256', use: 'sig' }]});
    }
  });

  it('has bundles of the storage server for Lambda and for containers', async() => {
    const storage = `${outputs.storage_origin}/bundled`;
    await createStorageDirectory(table).put({ uri: storage, controllers: []});
    const variables = { ...env, ...settings.storage };
    const script = `const bundle = await import(${JSON.stringify(new URL('../bundle/handler.mjs', import.meta.url).href)});
      const event = { rawPath: '/bundled', rawQueryString: '', headers: {}, isBase64Encoded: false, requestContext: { http: { method: 'GET' } } };
      const described = await bundle.storage(event);
      const root = await bundle.storage({ ...event, rawPath: '/bundled/root/' });
      await bundle.storageMaintenance();
      console.log(JSON.stringify([ described.statusCode, JSON.parse(described.body).id, root.statusCode ]));`;
    const lines = execFileSync('node', [ '--input-type=module', '-e', script ], { env: variables, encoding: 'utf8' }).trim().split('\n');
    expect(JSON.parse(lines.at(-1)!)).toEqual([ 200, storage, 401 ]);
    expect(JSON.parse(lines.at(-2)!)).toMatchObject({ event: 'swept' });

    const server = spawn('node', [ fileURLToPath(new URL('../bundle/storage.mjs', import.meta.url)) ], { env: { ...variables, PORT: '18084' }, stdio: 'inherit' });
    try {
      await expect.poll(async() => fetch('http://127.0.0.1:18084/bundled').then(async(response) => response.json(), () => undefined), { timeout: 20_000 })
        .toMatchObject({ id: storage });
    } finally {
      server.kill();
    }
  });
});
