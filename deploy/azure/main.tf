terraform {
  required_version = ">= 1.9"
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> 5.0" }
    archive = { source = "hashicorp/archive", version = "~> 2.0" }
  }
}

provider "azurerm" {
  subscription_id     = var.subscription_id
  storage_use_azuread = true
  features {}
}

data "azurerm_client_config" "current" {}

locals {
  # Every service has its own origin, because LWS and OpenID Connect fix the paths of their metadata
  all_origins = {
    identity = coalesce(var.identity_origin, "https://${var.name}-identity.azurewebsites.net")
    access   = coalesce(var.access_origin, "https://${var.name}-access.azurewebsites.net")
    storage  = coalesce(var.storage_origin, "https://${var.name}-storage.azurewebsites.net")
  }
  origins = { for name, origin in local.all_origins : name => origin if name != "storage" || var.create_storage_server }

  # The services that sign tokens
  signers = toset(["identity", "access"])

  signing_settings = { for name in local.signers : name => {
    KEY_VAULT_URL    = azurerm_key_vault.this.vault_uri
    SIGNING_KEY_NAME = azurerm_key_vault_key.signing[name].name
  } }
  settings = {
    identity = merge(local.signing_settings["identity"], { IDENTITY_PROVIDERS = jsonencode(var.identity_providers) })
    access = merge(local.signing_settings["access"], {
      TRUSTED_ISSUERS   = local.origins.identity
      ACCEPT_ANY_ISSUER = tostring(var.accept_any_identity_provider)
    })
    storage = {
      AUTHORIZATION_SERVER = local.origins.access
      ACCESS_TABLE_NAME    = azurerm_storage_table.this["access"].name
      BLOB_URL             = azurerm_storage_account.this.primary_blob_endpoint
      CONTAINER_NAME       = one(azurerm_storage_container.content[*].name)
      MAX_UPLOAD_BYTES     = tostring(var.max_upload_bytes)
    }
  }
}

resource "azurerm_resource_group" "this" {
  name     = var.name
  location = var.location
}

# Accounts, storages, access requests and grants

resource "azurerm_storage_account" "this" {
  name                            = replace(var.name, "-", "")
  resource_group_name             = azurerm_resource_group.this.name
  location                        = azurerm_resource_group.this.location
  account_tier                    = "Standard"
  account_replication_type        = var.replication_type
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false
  allow_nested_items_to_be_public = false

  # Deleted content can be recovered for some days
  blob_properties {
    delete_retention_policy {
      days = var.recovery_days
    }
  }
}

resource "azurerm_storage_container" "content" {
  count                 = var.create_storage_server ? 1 : 0
  name                  = "content"
  storage_account_id    = azurerm_storage_account.this.id
  container_access_type = "private"
}

resource "azurerm_role_assignment" "deployer_table" {
  scope                = azurerm_storage_account.this.id
  role_definition_name = "Storage Table Data Contributor"
  principal_id         = data.azurerm_client_config.current.object_id
}

resource "azurerm_storage_table" "this" {
  for_each           = local.origins
  name               = each.key
  storage_account_id = azurerm_storage_account.this.id
  depends_on         = [azurerm_role_assignment.deployer_table]
}

# Keys: tokens are signed in Key Vault, so the private keys can not be copied

resource "azurerm_key_vault" "this" {
  name                       = var.name
  resource_group_name        = azurerm_resource_group.this.name
  location                   = azurerm_resource_group.this.location
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = true
  soft_delete_retention_days = 90
}

resource "azurerm_role_assignment" "deployer_keys" {
  scope                = azurerm_key_vault.this.id
  role_definition_name = "Key Vault Crypto Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

resource "azurerm_key_vault_key" "signing" {
  for_each     = local.signers
  name         = "${each.key}-signing"
  key_vault_id = azurerm_key_vault.this.id
  key_type     = "RSA"
  key_size     = 2048
  key_opts     = ["sign", "verify"]
  depends_on   = [azurerm_role_assignment.deployer_keys]
}

# Services

data "archive_file" "bundle" {
  type        = "zip"
  source_file = "${path.module}/bundle/server.mjs"
  output_path = "${path.module}/bundle/server.zip"
}

resource "azurerm_service_plan" "this" {
  name                = var.name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  os_type             = "Linux"
  sku_name            = var.plan_sku
}

resource "azurerm_linux_web_app" "this" {
  for_each            = local.origins
  name                = "${var.name}-${each.key}"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  service_plan_id     = azurerm_service_plan.this.id
  https_only          = true
  zip_deploy_file     = data.archive_file.bundle.output_path

  ftp_publish_basic_authentication_enabled       = false
  webdeploy_publish_basic_authentication_enabled = false

  identity {
    type = "SystemAssigned"
  }
  site_config {
    always_on           = true
    minimum_tls_version = "1.2"
    http2_enabled       = true
    app_command_line    = "node server.mjs"
    application_stack {
      node_version = "22-lts"
    }
  }
  app_settings = merge(local.settings[each.key], {
    SERVICE                  = each.key
    ORIGIN                   = each.value
    TABLE_URL                = azurerm_storage_account.this.primary_table_endpoint
    TABLE_NAME               = azurerm_storage_table.this[each.key].name
    WEBSITE_RUN_FROM_PACKAGE = "1"
    # Changes with the code, so a new bundle is deployed
    BUNDLE_HASH = data.archive_file.bundle.output_sha256
  })
  logs {
    application_logs {
      file_system_level = "Information"
    }
    http_logs {
      file_system {
        retention_in_days = 7
        retention_in_mb   = 100
      }
    }
  }
}

# Each service can only use its own table and its own key

resource "azurerm_role_assignment" "table" {
  for_each             = local.origins
  scope                = azurerm_storage_table.this[each.key].resource_manager_id
  role_definition_name = "Storage Table Data Contributor"
  principal_id         = azurerm_linux_web_app.this[each.key].identity[0].principal_id
}

resource "azurerm_role_assignment" "key" {
  for_each             = local.signers
  scope                = azurerm_key_vault_key.signing[each.key].resource_versionless_id
  role_definition_name = "Key Vault Crypto User"
  principal_id         = azurerm_linux_web_app.this[each.key].identity[0].principal_id
}

# The storage server can also read the storages and grants, and use its container

resource "azurerm_role_assignment" "grants" {
  count                = var.create_storage_server ? 1 : 0
  scope                = azurerm_storage_table.this["access"].resource_manager_id
  role_definition_name = "Storage Table Data Reader"
  principal_id         = azurerm_linux_web_app.this["storage"].identity[0].principal_id
}

resource "azurerm_role_assignment" "content" {
  count                = var.create_storage_server ? 1 : 0
  scope                = azurerm_storage_container.content[0].id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_linux_web_app.this["storage"].identity[0].principal_id
}

resource "azurerm_storage_table_entity" "storage" {
  for_each         = var.storages
  storage_table_id = azurerm_storage_table.this["access"].id
  # The same encoding as in src/azureTable.ts: Base64 for URLs, without padding
  partition_key = "c3RvcmFnZQ"
  row_key       = replace(replace(trim(base64encode(each.key), "="), "+", "-"), "/", "_")
  entity = {
    value = jsonencode({ for name, value in each.value : name => value if value != null })
  }
}
