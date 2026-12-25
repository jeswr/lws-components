# Azure

This Terraform module creates the identity bridge, the authorization server, the access endpoints and a storage server for an existing Microsoft Entra tenant.

| Need | Service |
| --- | --- |
| Sign-in | Your Entra ID or External ID tenant |
| Services | Three App Service web apps, one for each origin |
| Signing keys | Key Vault. The private keys can not be exported |
| Accounts, storages, requests and grants | Table Storage |
| Content | A private Blob Storage container, and a table for names, types and links |
| Enforcement | The table |
| Access between services | Managed identities. Each app can use only its own table and key. The storage server can also read the grants |

> [!WARNING]
> This has been validated, not deployed. Table and Blob Storage were tested with Microsoft's emulator, and Key Vault has none. Try it in a test subscription first.

## Register your applications

In the Entra admin centre, register each application as a single-page or native application, and allow no implicit flow. Applications must request the `openid profile` scopes: without `profile`, tokens do not have the `oid` claim that identifies the user.

## Deploy

```sh
npm install && npm run build            # in the root of the repository
npm run bundle -w deploy/azure
cd deploy/azure
cat > terraform.tfvars <<'EOF'
subscription_id = "<subscription id>"
name            = "contoso-lws"
location        = "uksouth"
identity_providers = [{
  issuer         = "https://login.microsoftonline.com/<tenant id>/v2.0"
  clients        = { "<application id>" = "https://notes.example/id" }
  requiredClaims = { tid = "<tenant id>" }
}]
EOF
terraform init && terraform apply
```

You need the right to assign roles, such as Owner. New role assignments can take some minutes to work. If the first run fails with a 403, run it again. Restart the web apps if they started before their roles applied.

Storages work [as on AWS](../aws/README.md#add-a-storage).

## Before production

- **Set `identity_origin` to a domain you own**, and add it to the `-identity` app. Agent URIs start with it. Do the same for `storage_origin` and the `-storage` app, because the URIs of all resources start with it.
- Use a plan with at least two instances. `B1` is meant for trying it out.
- Send the logs to Log Analytics, and add alerts for `error`, `refused`, `reconcile-failed` and `sweep-failed` events.
- Set `max_upload_bytes`. The default is 100 MB. App Service ends requests that take longer than about four minutes.
- Grants are limited to 24 KB, because of the size limit of Table Storage.

## Rotate a signing key

Create a new version of the key in Key Vault and restart the app. It signs with the newest version and publishes all enabled ones. Disable the old version after an hour, and restart again.
