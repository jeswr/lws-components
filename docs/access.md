# Access requests and grants

**Use the LWS ODRL profile at the interface, and whichever engine suits you behind it.** The drafts already fix the language in which people ask for and grant access, so there is no policy language to choose there. Existing engines are useful for enforcement.

```
POST /requests/   an application asks for access       ┐ ODRL, as LWS defines
POST /grants/     the owner of the storage agrees      ┘
        │
        ▼
grant record      the source of truth
        │ translate
        ▼
engine            the grant store itself, Cedar, or OPA
```

## Choose an engine

| Engine | Choose it when | Trade-off |
| --- | --- | --- |
| **Grant store** (`StoreEnforcement`) | You are starting, or a storage has at most some hundreds of grants | No extra service, and revocation is immediate. Every decision reads all grants of the storage |
| **Amazon Verified Permissions** (`policy-cedar`) | You are on AWS and want policies and decisions in a managed, audited service | Eventually consistent: a revoked grant can work for a few seconds more |
| **Embedded Cedar** (`policy-cedar`) | You want Cedar without AWS | You distribute the policies |
| **Open Policy Agent** (`policy-opa`) | You already run OPA | Every OPA instance has to receive every change |

All of them are tested against the same reference evaluator.

### What does not fit

- **Cognito groups and Entra app roles** say what kind of user someone is. They can not express that one person gave another access to one resource. Use them for administrators.
- **S3 Access Grants, Azure RBAC and storage ACLs** have limits on the number of entries, and can not express a purpose or client. Use them to make sure that only your service can reach the data.
- **OpenFGA and SpiceDB** suit very large numbers of shares, but clients, purposes and times need conditional relationships. There is no adapter yet.
- **Keycloak Authorization Services** work, but tie your grants to Keycloak.

## Rules that the components follow

- An action, operand or operator that is not understood makes the whole document invalid. Ignoring it could give more access than the owner meant.
- A condition on something the request does not state is not met. This includes negative conditions, such as "any purpose except marketing".
- Only a controller of the storage can grant access, optionally only with specific applications.
- A revocation reports success only after the engine confirmed it. If it is interrupted, `reconcile` finishes it.

## Know the limits

- **Purpose is a promise.** A server can check the purpose that an application states, not what it does with the data afterwards. The drafts also do not say how an application states a purpose for a request, so you have to define that for your deployment.
- **A `create` permission limited by type or format never applies.** The draft evaluates the limit against the container, not the new resource. The reader refuses such permissions, so that owners do not expect something that does not work.
- **Access tokens last up to five minutes**, but grants are checked on every request, so revocation does not wait for them.
- **Large deployments:** `GET /grants/` reads the grants of every storage in the deployment. Restrict or replace it if you have many thousands.
