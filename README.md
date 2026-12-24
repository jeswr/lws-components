# LWS components

Building blocks for adding [Linked Web Storage](https://github.com/w3c/lws-protocol) (LWS) to infrastructure you already run. Keep your identity provider and your cloud, and put two small services next to them.

> [!WARNING]
> Version 0.1, written against W3C drafts that still change. Nothing here has run in a real AWS or Azure account yet, and it has had no independent security review. See [what has been tested](#what-has-been-tested).

```
 existing provider       identity bridge        access service            your storage
 (Cognito, Entra,   ID   gives the user   LWS   token exchange,   access  checks tokens
  Auth0, …)       ─────▶ an agent URI   ─────▶  requests, grants ───────▶ and grants
                  token               credential                   token
```

Keycloak can issue LWS credentials itself, so it does not need the bridge.

## Where to start

| You want to | Go to |
| --- | --- |
| Connect Cognito, Entra, Keycloak, Auth0, Okta or another provider | [Identity guide](docs/identity.md) |
| Choose how access grants are enforced | [Access guide](docs/access.md) |
| Deploy on AWS | [deploy/aws](deploy/aws) |
| Deploy on Azure | [deploy/azure](deploy/azure) |
| Use Keycloak | [deploy/keycloak](deploy/keycloak) |
| Protect a storage server you already have | [Storage guide](docs/storage.md) |

## Packages

Every service is a function from a Fetch API `Request` to a `Response`. Adapters for Node.js and AWS Lambda are included.

| Package | What it does |
| --- | --- |
| [`resource-server`](packages/resource-server) | Verifies access tokens and sends the 401 challenge and resource metadata that LWS prescribes |
| [`authorization-server`](packages/authorization-server) | The token exchange and metadata of the LWS OAuth Profile |
| [`identity-bridge`](packages/identity-bridge) | Gives users of any OpenID provider an agent URI and LWS credentials |
| [`access-grants`](packages/access-grants) | The access request and grant endpoints, and a strict reader for the LWS ODRL profile |
| [`policy-cedar`](packages/policy-cedar) | Translates grants to Cedar, for Amazon Verified Permissions or embedded use |
| [`policy-opa`](packages/policy-opa) | Enforces grants with Open Policy Agent |
| [`gateway`](packages/gateway) | Combines the authorization server and access endpoints with a durable store. The deployments run this |
| [`common`](packages/common) | Signing with local or cloud keys, key caching, safe fetching, adapters |

The packages are not on npm yet. For a server that implements LWS itself, see [LinkedWebStorage](https://github.com/jeswr/LinkedWebStorage), a plugin for Community Solid Server.

## Development

Needs Node.js 22.12 or later.

```sh
npm install
npm test            # no other software needed
npm run bundle -w deploy/aws -w deploy/azure
npm run test:live   # also needs Docker and Terraform
```

## What has been tested

| Part | Tested against | Not tested |
| --- | --- | --- |
| Token exchange, bridge, access endpoints | Unit tests, and complete runs from sign-in to revocation | Other LWS implementations |
| Keycloak realm | Keycloak 26.8 | Browser sign-in, clusters |
| Cedar policies | The Cedar engine: 5,000 generated decisions agree with the reference evaluator | Amazon Verified Permissions |
| OPA policy | Open Policy Agent: 2,000 generated decisions agree with the reference evaluator | OPA bundles, several OPA instances |
| AWS deployment | Applied to the moto emulator, with Cognito users, KMS signing and DynamoDB | A real account, IAM policies, API Gateway |
| Azure deployment | `terraform validate`, and Table Storage against Azurite | A real subscription, Key Vault, App Service |

## Planned

1. **Storage adapter for S3 and Azure Blob Storage**: LWS resources and containers on object storage, with audit events for every read and short-lived signed URLs for large files.
2. **Browser sign-in for the bridge**, so applications from other organisations can use it.
3. **Conformance tests** that check a running deployment against the drafts.
4. **Encryption with a key per user**, so that erasing the key erases the data.
5. **An adapter that presents an existing record API, such as FHIR, as LWS resources.**

## Licence

[MIT](LICENSE). `packages/access-grants/test/spec-examples.json` contains examples from the W3C LWS drafts, which have [their own licence](https://github.com/w3c/lws-protocol).
