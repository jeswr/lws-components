# Storage

There are two ways to get a storage server:

- **Run the one in this repository.** It implements the LWS core protocol, and keeps content in S3 or Azure Blob Storage.
- **Protect one you already have.** See [below](#protect-your-own-storage-server).

## Run the storage server

The [AWS](../deploy/aws) and [Azure](../deploy/azure) deployments include it, connected to the access service. Each storage has a URI, such as `https://storage.example/alice`:

| Address | What it is |
| --- | --- |
| `/alice` | The storage description, which anyone can read |
| `/alice/root/` | The root container. All resources are below it |
| `/alice/linkset/…`, `/alice/description/…` | The metadata of the resource with the same path in `root` |

```sh
curl https://storage.example/alice/root/ \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: text/plain' -H 'Slug: hello.txt' -d 'Hello'
```

It supports containers with pages, conditional requests, byte ranges, linksets, and JSON Patch for JSON resources.

### How it keeps data

Bytes go to the object store under random keys, and are never changed there. Everything else goes to a table: names, types, links and versions. So creating or deleting a resource is one write that either happens or does not, and a list always agrees with the resources in it. If the server stops during an upload or a deletion, a task that runs every five minutes removes what was left behind.

Only the storage server can read the bucket. Object keys mean nothing without the table, so back up the two together.

### Who can do what

- The controllers of a storage can do everything in it, through the applications in `clients`.
- Everyone else needs a grant for each operation, for example `create` on the container. A change that would give a resource another type or format needs a grant for both.
- Only a controller can delete a container together with its content.
- Lists have only the resources that the caller can read.
- Without access, a resource that does not exist gives the same answer as one that does.

Every decision is logged as an `access` event before the operation takes place, reads included.

### Limits

- **On AWS Lambda, uploads can be 4 MB at most**, because Lambda limits requests. Larger resources are read through a signed URL. For larger uploads, [run the same server in a container](../deploy/aws/README.md#accept-larger-uploads).
- A signed URL works for 60 seconds, for anyone who has it.
- Every request for a list reads the whole container. Use subcontainers instead of tens of thousands of resources in one.
- Resources can not be moved to another container. There are no quotas per storage.
- Azure lets you recover deleted content for `recovery_days`, but not the metadata: Table Storage has no recovery of its own.

### Use it elsewhere

`createStorageServer` in `packages/storage` takes a `Table` and an `ObjectStore`. Each is an interface with a few functions, and has a test that every implementation must pass: `testTable` and `testObjectStore`. To decide with OPA or another engine that answers one question at a time, wrap it with `authorizeEach`.

## Protect your own storage server

A storage server has two jobs on every request: find out who is asking, and decide whether they may.

```ts
import { StoreEnforcement } from '@lws-components/access-grants';
import { createAccessStore, createStorageDirectory } from '@lws-components/gateway';
import { LwsResourceServer, UnauthorizedError } from '@lws-components/resource-server';

const storage = 'https://storage.example/alice';
const tokens = new LwsResourceServer({ realms: [storage], authorizationServer: 'https://access.example' });
const grants = new StoreEnforcement(createAccessStore(table, createStorageDirectory(table)));

async function handle(request: Request): Promise<Response> {
  const metadata = tokens.metadata(request);
  if (metadata) return metadata;

  let caller;
  try {
    caller = await tokens.authenticate(request);
  } catch (error) {
    if (error instanceof UnauthorizedError) return error.response;
    throw error;
  }

  const resource = await findResource(request.url);
  const allowed = await grants.isAllowed(storage, {
    subject: caller?.subject,
    client: caller?.client,
    action: 'read',              // read, modify, create or delete
    resource: request.url,       // for create: the container
    containers: resource.containers,
    types: resource.types,
    format: resource.format,
    now: Date.now(),
  });
  if (!allowed) return caller ? new Response(null, { status: 403 }) : tokens.challenge(request.url);
  return serve(resource);
}
```

`table` is the table of your deployment: see `createDynamoTable` in `deploy/aws` and `createAzureTable` in `deploy/azure`. The storage only needs to read it.

## Get these right

- **Use public URLs.** Behind a proxy, rebuild the URL from configuration, not from the `Host` header.
- **Pass every container, direct and indirect.** LWS does not derive containment from the URL.
- **The owner is not included.** Grants are for others. Let the controllers of a storage through before you check grants.
- **Deny if the check fails.** An error from the engine is not a yes.
- **Log every decision, reads included**, with the subject, client, resource and grant.

## API Gateway on AWS

The [JWT authorizer](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html) of HTTP APIs can verify the access tokens, because the deployments sign with RSA and publish OpenID metadata. It does not send the LWS challenge, so clients would not learn where to get a token. Verify tokens in the storage server unless you add that challenge yourself.

## Object storage

Per-person permissions do not fit in bucket policies or ACLs. Keep buckets private, let only the storage server read them, and check grants there. For large files, answer with a signed URL that expires within a minute or so. Such a URL works for anyone who has it, and revocation does not stop it.
