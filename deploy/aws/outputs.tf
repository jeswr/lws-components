output "identity_origin" {
  description = "Exchange Cognito ID tokens for LWS credentials here"
  value       = local.identity_origin
}

output "authorization_server" {
  description = "Configure this as the authorization server of your storage"
  value       = local.access_origin
}

output "access_request_endpoint" {
  value = "${local.access_origin}/requests/"
}

output "access_grant_endpoint" {
  value = "${local.access_origin}/grants/"
}

output "user_pool_issuer" {
  value = "https://${aws_cognito_user_pool.this.endpoint}"
}

output "client_ids" {
  description = "Cognito client ID of each application"
  value       = { for name, client in aws_cognito_user_pool_client.this : name => client.id }
}

output "table_name" {
  value = aws_dynamodb_table.this.name
}

output "policy_store_id" {
  value = one(aws_verifiedpermissions_policy_store.this[*].id)
}
