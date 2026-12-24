# AWS

This Terraform module creates the identity bridge, the authorization server and the access endpoints.

| Need | Service |
| --- | --- |
| Sign-in | Cognito user pool |
| Services | Lambda behind two HTTP APIs, one for each origin |
| Signing keys | KMS. The private keys can not be exported |
| Accounts, storages, requests and grants | DynamoDB, with point-in-time recovery |
| Enforcement | The table, or Verified Permissions with `use_verified_permissions = true` |
| Logs | CloudWatch, one line of JSON per issued token, refusal, request and grant |

> [!WARNING]
> This has been applied to an emulator, not to a real AWS account. The emulator does not check the IAM policies, and does not have Verified Permissions. Try it in a test account first.

## Deploy

```sh
npm install && npm run build            # in the root of the repository
npm run bundle -w deploy/aws
cd deploy/aws
cat > terraform.tfvars <<'EOF'
applications = {
  notes = {
    client_uri    = "https://notes.example/id"
    callback_urls = ["https://notes.example/callback"]
  }
}
EOF
terraform init && terraform apply
```

The outputs have the addresses that your applications and your storage need. [The identity guide](../../docs/identity.md#use-the-bridge) shows how to exchange tokens.

## Add a storage

A storage needs the agent URI of its owner. Sign the owner in once, exchange the ID token at the bridge, and take `sub` from the result. Then:

```hcl
storages = {
  "https://storage.example/alice" = {
    controllers = ["https://<bridge>/agents/<id>"]
    clients     = ["https://notes.example/id"]
  }
}
```

Without `clients`, every application that the owner uses can grant access in their name. LWS advises against that. If your service creates storages itself, use `createStorageDirectory(table).put(...)` instead of this variable.

## Before production

- **Set `identity_origin` to a domain you own.** Agent URIs start with it. Add the domain to the `lws-identity` API.
- Keep the Terraform state in an encrypted, shared backend.
- Add alarms for `error` and `refused` events, 5xx responses, and errors of the `lws-maintenance` function, which finishes interrupted revocations.
- Give the storage server its own role with `dynamodb:GetItem` and `dynamodb:Query` on the table.

## Rotate a signing key

Create an RSA 2048 key for signing in KMS. Put its ARN in `signing_keys` and the ARN of the old key in `previous_signing_keys`. The old key stays published, so tokens that are in use remain valid. Remove it after an hour.
