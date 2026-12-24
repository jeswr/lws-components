# Keycloak

Keycloak can issue LWS credentials itself. This realm adds a client scope named `lws` that does it.

Tested with Keycloak 26.8.

## Try it

```sh
KEYCLOAK_ADMIN_PASSWORD=choose-one docker compose up
```

Add a user and set **Agent URI** to an HTTPS URL. ID tokens of that user then have:

| Claim | Value | Comes from |
| --- | --- | --- |
| `sub` | The agent URI | The user attribute `lws_subject` |
| `azp` | The client URI | The client ID, which is a URL |
| `aud` | The client and the LWS authorization server | `LWS_AUTHORIZATION_SERVER` |

Exchange the ID token at the authorization server of the [gateway](../../packages/gateway). Put the realm URL, such as `https://keycloak.example/realms/lws`, in its `TRUSTED_ISSUERS`.

## Add it to an existing realm

1. In **Realm settings → User profile**, add the attribute `lws_subject`. **Only administrators may edit it.** A user who can edit it can become anyone.
2. Leave **Unmanaged attributes** disabled, or set it to an option that only administrators can use, for the same reason.
3. Copy the client scope `lws` from [`realm.json`](realm.json).
4. Create your LWS applications with a URL as client ID, and add the scope to them as a default scope.

Give every user another agent URI. Keycloak does not enforce this, so let your provisioning do it.

## Storage of other organisations

A server that does not trust your realm looks up the agent URI. The document there must name your realm:

```json
{
  "@context": ["https://www.w3.org/ns/cid/v1"],
  "id": "https://people.example/alice",
  "service": [{
    "type": "https://www.w3.org/ns/lws#OpenIdProvider",
    "serviceEndpoint": "https://keycloak.example/realms/lws"
  }]
}
```

Serve it as `application/cid`. Keycloak does not host these documents. If you do not want to either, use the [identity bridge](../../docs/identity.md) in front of Keycloak instead.

## Production

`compose.yaml` runs Keycloak in development mode. Follow [Keycloak's production guide](https://www.keycloak.org/server/configuration-production) for TLS, a database and the hostname. The hostname is part of the issuer, so choose it before you create users.
