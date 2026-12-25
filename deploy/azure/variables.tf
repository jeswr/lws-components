variable "subscription_id" {
  type = string
}

variable "name" {
  description = "Prefix for the names of all resources. Must be unique in Azure: 3 to 24 lowercase letters, digits and hyphens"
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,22}[a-z0-9]$", var.name))
    error_message = "Use 3 to 24 lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "location" {
  type = string
}

variable "identity_providers" {
  description = "Microsoft Entra tenants or other OpenID providers whose users can sign in. `clients` has the client URI for each application ID"
  type = list(object({
    issuer         = string
    clients        = map(string)
    accountClaim   = optional(string, "oid")
    requiredClaims = optional(map(string), {})
  }))
  validation {
    condition     = length(var.identity_providers) > 0
    error_message = "At least one identity provider is required."
  }
}

variable "storages" {
  description = "Storages to manage, by URI. Controllers are agent URIs that may grant access. Limit this to specific clients with `clients`"
  type = map(object({
    controllers = list(string)
    clients     = optional(list(string))
  }))
  default = {}
}

variable "accept_any_identity_provider" {
  description = "Accept users of every OpenID provider that their identifier document names, as in open LWS ecosystems"
  type        = bool
  default     = false
}

variable "identity_origin" {
  description = "Origin of the identity bridge if you put a custom domain in front of it. Agent URIs start with it, so choose it before the first user signs in"
  type        = string
  default     = null
}

variable "access_origin" {
  description = "Origin of the authorization server if you put a custom domain in front of it"
  type        = string
  default     = null
}

variable "plan_sku" {
  type    = string
  default = "B1"
}

variable "replication_type" {
  type    = string
  default = "ZRS"
}

variable "create_storage_server" {
  description = "Create a storage server on Blob Storage. Set this to false if you protect a storage server of your own"
  type        = bool
  default     = true
}

variable "storage_origin" {
  description = "Origin of the storage server if you put a custom domain in front of it. The URIs of storages and all their resources start with it"
  type        = string
  default     = null
}

variable "max_upload_bytes" {
  description = "Largest resource that the storage server accepts"
  type        = number
  default     = 104857600
}

variable "recovery_days" {
  description = "How long deleted content can still be recovered by an operator"
  type        = number
  default     = 30
}
