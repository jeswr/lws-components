// Runs the Touchstone conformance tests against the components. See README.md.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { generatePrivateJwk } from '@lws-components/common';
import { startServers } from './server.mjs';

const touchstone = process.env.TOUCHSTONE_DIR && resolve(process.env.TOUCHSTONE_DIR);
if (!touchstone) {
  console.error('Set TOUCHSTONE_DIR to a built checkout of https://github.com/ebremer/touchstone.');
  process.exit(2);
}
const reports = resolve(process.env.REPORT_DIR ?? join(import.meta.dirname, 'runs'));
const fixtures = 'http://127.0.0.1:18110';
const owner = `${fixtures}/agents/alice`;

await mkdir(reports, { recursive: true });
// The services log every decision. Kept apart, so that the output is only about the tests.
const serviceLog = createWriteStream(join(reports, 'services.log'));
console.log = (line) => void serviceLog.write(`${line}\n`);

const privateKey = await generatePrivateJwk('ES256');
const { access, storage, stop } = await startServers({ accessPort: 18111, storagePort: 18112, privateKey, owner });

// JSON is YAML. The keys are made for this run and are worth nothing after it.
const registry = join(reports, 'targets.yaml');
await writeFile(registry, JSON.stringify({ targets: { 'lws-components': {
  storage,
  adapter: 'env',
  capabilities: [ 'Authentication', 'HarnessIssuedTokens', 'ReachableFixtures' ],
  properties: {
    'as.signingKey': JSON.stringify(privateKey),
    'as.clientId': 'https://touchstone.example/client',
    'cidUrl.alice': owner,
    'cidUrl.bob': `${fixtures}/agents/bob`,
    'fixtures.baseUrl': `${fixtures}/`,
    'fixtures.bind': '127.0.0.1:18110',
    'origins': access,
  },
}}}, null, 2), { mode: 0o600 });

const child = spawn('java', [
  '-jar', join(touchstone, 'harness-cli/target/touchstone.jar'), 'run',
  '--target', 'lws-components', '--targets', registry, '--report-dir', reports,
  '--catalog', join(touchstone, 'catalog'), '--definitions', join(touchstone, 'definitions'),
  ...process.argv.slice(2),
], { stdio: 'inherit' });
// 0: conformant, 1: not conformant, 2: no verdict
process.exitCode = await new Promise((done) => {
  child.on('error', (error) => {
    console.error(error.message);
    done(2);
  });
  child.on('exit', (code) => done(code ?? 2));
});
stop();
