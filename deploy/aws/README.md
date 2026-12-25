# AWS

This Terraform module creates the identity bridge, the authorization server, the access endpoints and a storage server.

| Need | Service |
| --- | --- |
| Sign-in | Cognito user pool |
| Services | Lambda behind three HTTP APIs, one for each origin |
| Signing keys | KMS. The private keys can not be exported |
| Accounts, storages, requests and grants | DynamoDB, with point-in-time recovery |
| Content | A private S3 bucket, and a second DynamoDB table for names, types and links |
| Enforcement | The table, or Verified Permissions with `use_verified_permissions = true` |
| Logs | CloudWatch, one line of JSON per issued token, refusal, request, grant and access to a resource |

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
  "https://<storage>/alice" = {
    controllers = ["https://<bridge>/agents/<id>"]
    clients     = ["https://notes.example/id"]
  }
}
```

The URI must start with the `storage_origin` output. To protect a storage server of your own instead, set `create_storage_server = false` and use its URIs.

Without `clients`, every application that the owner uses can grant access in their name. LWS advises against that. If your service creates storages itself, use `createStorageDirectory(table).put(...)` instead of this variable.

## Accept larger uploads

Lambda limits uploads to 4 MB. The bundle also has the storage server as a streaming Node.js server, for ECS or another container service:

```sh
docker build -t lws-storage deploy/aws
```

Give it the environment variables and the IAM permissions of the `lws-storage` function, and set `MAX_UPLOAD_BYTES` if 100 MB is not right for you. Then point the domain in `storage_origin` at it. Keep the `lws-storage-maintenance` function, which cleans up for both.

## Before production

- **Set `identity_origin` to a domain you own.** Agent URIs start with it. Add the domain to the `lws-identity` API. Do the same for `storage_origin` and `lws-storage`, because the URIs of all resources start with it.
- Keep the Terraform state in an encrypted, shared backend.
- Add alarms for `error` and `refused` events, 5xx responses, and errors of the `lws-maintenance` function, which finishes interrupted revocations, and `lws-storage-maintenance`, which removes interrupted uploads.
- Decide how long deleted content can be recovered, with `recovery_days`. The default is 30.
- If you use your own storage server, give it a role with only `dynamodb:GetItem` and `dynamodb:Query` on the table.

## Rotate a signing key

Create an RSA 2048 key for signing in KMS. Put its ARN in `signing_keys` and the ARN of the old key in `previous_signing_keys`. The old key stays published, so tokens that are in use remain valid. Remove it after an hour.
