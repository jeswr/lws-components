output "identity_origin" {
  description = "Exchange ID tokens of the identity provider for LWS credentials here"
  value       = local.origins.identity
}

output "authorization_server" {
  description = "Configure this as the authorization server of your storage"
  value       = local.origins.access
}

output "access_request_endpoint" {
  value = "${local.origins.access}/requests/"
}

output "access_grant_endpoint" {
  value = "${local.origins.access}/grants/"
}

output "table_url" {
  value = azurerm_storage_account.this.primary_table_endpoint
}

output "storage_origin" {
  description = "The URIs of storages must start with this"
  value       = var.create_storage_server ? local.origins.storage : null
}
