# Conformance tests

Runs [Touchstone](https://github.com/ebremer/touchstone), the suite behind the [published LWS conformance results](https://ebremer.com/lws/conformance), against the access service and the storage server. Both run on this machine and keep their data in memory. Everything else is the code that the AWS and Azure deployments use.

Needs Node.js 22.12 and JDK 21, or later.

```sh
git clone --depth 1 https://github.com/ebremer/touchstone ../touchstone
(cd ../touchstone && ./mvnw -q clean install -DskipTests)
npm install
TOUCHSTONE_DIR=../touchstone npm run test:conformance
```

Add `-- --module core/containers` to run a part. Reports, and the log of the services, are in `conformance/runs`, or in `REPORT_DIR` if that is set.

| Exit code | Meaning |
| --- | --- |
| 0 | Conformant: every MUST test that applies passed |
| 1 | A MUST test failed, or could not be decided |
| 2 | No verdict: the tests did not run |

## Result

With Touchstone `3fe0f29`, for the drafts of 18 December 2026: conformant. Of 291 tests, 149 passed, 2 did not, and 140 do not apply.

The two are advisory, and expected:

| Test | Level | Why |
| --- | --- | --- |
| `access-grant-extensions-accepted` | MAY | Grants with terms that this service does not know are refused, because ignoring one could grant more than was meant |
| `access-grant-inbox-notified` | SHOULD | The service does not deliver notifications to an inbox yet |

Tests do not apply when they are about something optional that a server does not offer. Here, that is mainly type indexes and search, webhook notifications, moving resources, and signing in with a self-issued identity (CID) or SAML. The identity bridge, Keycloak, S3 and Azure Blob Storage are not part of this run.
