# Identity: connect an existing provider

LWS identifies users and applications by URI. An authentication credential for the OpenID Connect suite is an ID token in which:

- `sub` is the URI of the user, called the agent URI;
- `azp` is the URI of the application;
- `aud` contains the application, and should contain the LWS authorization server.

Most providers use opaque identifiers for both. That leaves three ways to connect one.

| Approach | Works with other organisations' storage | Use it when |
| --- | --- | --- |
| **Configure the provider** to issue URIs | Yes | The provider allows it, as Keycloak does |
| **Identity bridge** | Yes | The provider does not allow it, as with Cognito and Entra |
| **Private mapping** in the authorization server (`mappedProvider`) | No | Users only ever need your own storage |

Choose the bridge over the private mapping if you are not sure. Moving from the mapping to the bridge later gives users another URI unless you plan for it, and grants name users by URI.

## Providers

| Provider | URI as `sub` | URI as client ID | Approach | Identify accounts by |
| --- | --- | --- | --- | --- |
| Amazon Cognito | No, `sub` is [locked](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-token-generation.html) | No | Bridge | `sub` |
| Microsoft Entra ID and External ID | No, `sub` is [restricted](https://learn.microsoft.com/entra/identity-platform/reference-claims-customization) | No | Bridge | `oid` |
| Keycloak 26 | Yes, tested | Yes, tested | Configure | |
| Auth0 | Not checked | Not checked | Bridge | `sub` |
| Okta | [Editable](https://developer.okta.com/docs/guides/customize-tokens-returned-from-okta/main/) on a custom authorization server, untested | Not checked | Bridge | `sub` |
| Google, Ping and other OpenID providers | Not checked | Not checked | Bridge | `sub` |

A native token exchange feature does not replace the LWS authorization server. LWS needs the `resource` parameter mapped to a realm, a URI as `client_id`, and metadata at `/.well-known/lws-configuration`. Cognito, Entra and Keycloak do not document this combination.

### Amazon Cognito

Follow [deploy/aws](../deploy/aws), which creates the user pool. For an existing pool, use this provider configuration:

```json
{
  "issuer": "https://cognito-idp.<region>.amazonaws.com/<pool id>",
  "clients": { "<app client id>": "https://app.example/id" },
  "requiredClaims": { "token_use": "id" }
}
```

### Microsoft Entra

Follow [deploy/azure](../deploy/azure).

```json
{
  "issuer": "https://login.microsoftonline.com/<tenant id>/v2.0",
  "clients": { "<application id>": "https://app.example/id" },
  "accountClaim": "oid",
  "requiredClaims": { "tid": "<tenant id>" }
}
```

- Use `oid`, not `sub`. The `sub` of Entra is different in every application, so one user would become several agents.
- Applications must request the `openid profile` scopes, because `oid` is only included with `profile`.
- Do not use the `common` or `organizations` issuers. Add one entry for each tenant that you accept.
- For External ID, use the exact `issuer` from the tenant's OpenID configuration document.

### Keycloak

Follow [deploy/keycloak](../deploy/keycloak). No bridge is needed.

### Auth0, Okta and others

Configure the bridge with the exact `issuer` from the provider's OpenID configuration, including a trailing slash if there is one. Provide the client URI for each client ID. These providers have not been tested.

## Use the bridge

The application signs the user in as it does today. It then exchanges the ID token twice:

1. At the bridge, for an LWS credential. `audience` is the authorization server of the storage.
2. At that authorization server, for an access token. `resource` is the URL that returned 401.

```sh
curl https://id.example/token \
  -d grant_type=urn:ietf:params:oauth:grant-type:token-exchange \
  -d audience=https://access.example \
  -d subject_token=$ID_TOKEN \
  -d subject_token_type=urn:ietf:params:oauth:token-type:id_token \
  -d requested_token_type=urn:ietf:params:oauth:token-type:id_token
```

The bridge publishes an identifier document for each user at the agent URI. It names the bridge as the user's OpenID provider, which is how other authorization servers know that they can trust it.

The bridge has no sign-in page yet. Only applications registered with your own provider can use it.

## Before the first user signs in

- **Choose the bridge's domain carefully.** Agent URIs start with it, and grants refer to them. Changing the domain later breaks both.
- **Decide what happens when a user leaves.** Keep the agent identifier reserved. Never give it to someone else.
- **Do not put personal data in agent URIs.** They are public. The bridge uses random identifiers.
- **Keep client URIs stable**, because grants can be limited to a client.

## Security choices in this repository

- The authorization server refuses ID tokens that do not name it in `aud`. The draft allows them, but whoever receives such a token could replay it.
- Only asymmetric signatures are accepted.
- Identifier documents and keys are fetched over HTTPS from public addresses only, with limits on size and time.
- An issuer that is not in the trusted list is accepted only if `ACCEPT_ANY_ISSUER` is on and the user's identifier document names it.
