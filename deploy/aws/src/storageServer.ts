import { createServer } from 'node:http';
import { toNodeListener } from '@lws-components/common';
import { required } from '@lws-components/gateway';
import { createStorage } from './storage.js';

// The storage server for container services such as ECS. Unlike Lambda, it streams, so resources can be large

const { env } = process;
const { handler } = createStorage(env);
const server = createServer(toNodeListener(handler, required(env, 'ORIGIN')));
server.listen(Number(env.PORT ?? 8080));
process.on('SIGTERM', (): void => void server.close());
