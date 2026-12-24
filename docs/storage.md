# Protect your storage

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

Per-person permissions do not fit in bucket policies or ACLs. Keep buckets private, let only the storage server read them, and check grants there. For large files, answer with a signed URL that expires within a minute or so. Note that such a URL works for anyone who has it, and that revocation does not stop it.
