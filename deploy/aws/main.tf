terraform {
  required_version = ">= 1.9"
  required_providers {
    aws     = { source = "hashicorp/aws", version = "~> 6.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.0" }
  }
}

data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  log_groups = "arn:${data.aws_partition.current.partition}:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/${var.name}-*"

  identity_origin = coalesce(var.identity_origin, aws_apigatewayv2_api.this["identity"].api_endpoint)
  access_origin   = coalesce(var.access_origin, aws_apigatewayv2_api.this["access"].api_endpoint)

  # What each function may do with the table. A partition holds one kind of entry: see packages/gateway/src/stores.ts
  partitions = {
    identity = ["account", "agent"]
    access   = ["record", "policy|*", "AccessGrant|*", "AccessRequest|*"]
  }

  # The maintenance functions run the same code as the services, on a schedule
  functions = merge({
    identity    = { service = "identity", handler = "identity", timeout = 10, environment = local.identity_environment }
    access      = { service = "access", handler = "access", timeout = 10, environment = local.access_environment }
    maintenance = { service = "access", handler = "maintenance", timeout = 300, environment = local.access_environment }
    }, var.create_storage_server ? {
    storage             = { service = "storage", handler = "storage", timeout = 29, environment = local.storage_environment }
    storage-maintenance = { service = "storage", handler = "storageMaintenance", timeout = 300, environment = local.storage_environment }
  } : {})

  # Every service has its own origin, because LWS and OpenID Connect fix the paths of their metadata
  services = toset(concat(["identity", "access"], var.create_storage_server ? ["storage"] : []))

  maintenance = toset(concat(["maintenance"], var.create_storage_server ? ["storage-maintenance"] : []))

  # Module keys, unless the configuration names others
  signing_keys = { for name, key in aws_kms_key.signing : name => lookup(var.signing_keys, name, key.arn) }

  policy_store_id = var.use_verified_permissions ? aws_verifiedpermissions_policy_store.this[0].id : ""

  signing_environment = { for name, key in local.signing_keys : name => {
    SIGNING_KEY_ID           = key
    PREVIOUS_SIGNING_KEY_IDS = join(" ", lookup(var.previous_signing_keys, name, []))
  } }
  identity_environment = merge(local.signing_environment["identity"], {
    ORIGIN = local.identity_origin
    IDENTITY_PROVIDERS = jsonencode(concat([{
      issuer         = "https://${aws_cognito_user_pool.this.endpoint}"
      clients        = { for name, app in var.applications : aws_cognito_user_pool_client.this[name].id => app.client_uri }
      requiredClaims = { token_use = "id" }
    }], var.additional_identity_providers))
  })
  access_environment = merge(local.signing_environment["access"], {
    ORIGIN            = local.access_origin
    TRUSTED_ISSUERS   = local.identity_origin
    ACCEPT_ANY_ISSUER = tostring(var.accept_any_identity_provider)
    POLICY_STORE_ID   = local.policy_store_id
  })
}

# Keys: tokens are signed in KMS, so the private keys can not be copied

resource "aws_kms_key" "signing" {
  for_each                 = toset(["identity", "access"])
  description              = "${var.name}: signs the tokens of the ${each.key} service"
  key_usage                = "SIGN_VERIFY"
  customer_master_key_spec = "RSA_2048"
  deletion_window_in_days  = 30
}

# Accounts, storages, access requests and grants

resource "aws_dynamodb_table" "this" {
  name                        = var.name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "partition"
  range_key                   = "key"
  deletion_protection_enabled = var.deletion_protection

  attribute {
    name = "partition"
    type = "S"
  }
  attribute {
    name = "key"
    type = "S"
  }
  point_in_time_recovery {
    enabled = true
  }
  server_side_encryption {
    enabled = true
  }
}

resource "aws_dynamodb_table_item" "storage" {
  for_each   = var.storages
  table_name = aws_dynamodb_table.this.name
  hash_key   = "partition"
  range_key  = "key"
  item = jsonencode({
    partition = { S = "storage" }
    key       = { S = each.key }
    value     = { S = jsonencode({ for name, value in each.value : name => value if value != null }) }
  })
}

# Optional: enforce grants with Verified Permissions

resource "aws_verifiedpermissions_policy_store" "this" {
  count       = var.use_verified_permissions ? 1 : 0
  description = "${var.name}: Linked Web Storage access grants"
  validation_settings {
    mode = "STRICT"
  }
}

resource "aws_verifiedpermissions_schema" "this" {
  count           = var.use_verified_permissions ? 1 : 0
  policy_store_id = aws_verifiedpermissions_policy_store.this[0].policy_store_id
  definition {
    value = file("${path.module}/cedar.schema.json")
  }
}

# Functions

data "archive_file" "bundle" {
  type        = "zip"
  source_file = "${path.module}/bundle/handler.mjs"
  output_path = "${path.module}/bundle/handler.zip"
}

resource "aws_cloudwatch_log_group" "this" {
  for_each          = local.functions
  name              = "/aws/lambda/${var.name}-${each.key}"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "this" {
  for_each         = local.functions
  function_name    = "${var.name}-${each.key}"
  role             = aws_iam_role.this[each.value.service].arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "handler.${each.value.handler}"
  filename         = data.archive_file.bundle.output_path
  source_code_hash = data.archive_file.bundle.output_base64sha256
  memory_size      = 512
  timeout          = each.value.timeout

  environment {
    variables = merge(each.value.environment, {
      TABLE_NAME = aws_dynamodb_table.this.name
    })
  }
  depends_on = [aws_cloudwatch_log_group.this, aws_iam_role_policy.this, aws_iam_role_policy.storage]
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "this" {
  for_each           = local.services
  name               = "${var.name}-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "this" {
  for_each = local.partitions

  statement {
    actions   = ["kms:Sign"]
    resources = [local.signing_keys[each.key]]
  }
  statement {
    actions   = ["kms:GetPublicKey"]
    resources = concat([local.signing_keys[each.key]], lookup(var.previous_signing_keys, each.key, []))
  }
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.this.arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = each.value
    }
  }
  dynamic "statement" {
    for_each = each.key == "access" ? [1] : []
    content {
      actions   = ["dynamodb:GetItem", "dynamodb:Query"]
      resources = [aws_dynamodb_table.this.arn]
      condition {
        test     = "ForAllValues:StringEquals"
        variable = "dynamodb:LeadingKeys"
        values   = ["storage"]
      }
    }
  }
  dynamic "statement" {
    for_each = each.key == "access" && var.use_verified_permissions ? [1] : []
    content {
      actions   = ["verifiedpermissions:CreatePolicy", "verifiedpermissions:DeletePolicy", "verifiedpermissions:IsAuthorized"]
      resources = [aws_verifiedpermissions_policy_store.this[0].arn]
    }
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [local.log_groups]
  }
}

resource "aws_iam_role_policy" "this" {
  for_each = local.partitions
  role     = aws_iam_role.this[each.key].id
  policy   = data.aws_iam_policy_document.this[each.key].json
}

# Addresses

resource "aws_apigatewayv2_api" "this" {
  for_each      = local.services
  name          = "${var.name}-${each.key}"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "this" {
  for_each               = local.services
  api_id                 = aws_apigatewayv2_api.this[each.key].id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.this[each.key].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "this" {
  for_each  = local.services
  api_id    = aws_apigatewayv2_api.this[each.key].id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.this[each.key].id}"
}

resource "aws_apigatewayv2_stage" "this" {
  for_each    = local.services
  api_id      = aws_apigatewayv2_api.this[each.key].id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_rate_limit  = var.requests_per_second
    throttling_burst_limit = var.requests_per_second * 2
  }
}

resource "aws_lambda_permission" "api" {
  for_each      = local.services
  statement_id  = "api"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.this[each.key].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this[each.key].execution_arn}/*"
}

resource "aws_cloudwatch_event_rule" "maintenance" {
  name                = "${var.name}-maintenance"
  description         = "Finishes interrupted grants, revocations, uploads and deletions"
  schedule_expression = "rate(5 minutes)"
}

resource "aws_cloudwatch_event_target" "maintenance" {
  for_each = local.maintenance
  rule     = aws_cloudwatch_event_rule.maintenance.name
  arn      = aws_lambda_function.this[each.key].arn
}

resource "aws_lambda_permission" "maintenance" {
  for_each      = local.maintenance
  statement_id  = "schedule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.this[each.key].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.maintenance.arn
}
