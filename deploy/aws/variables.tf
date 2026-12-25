variable "name" {
  description = "Prefix for the names of all resources: lowercase letters, digits and hyphens"
  type        = string
  default     = "lws"
}

variable "applications" {
  description = "Applications that sign users in. `client_uri` is the URI that identifies the application in access grants"
  type = map(object({
    client_uri    = string
    callback_urls = list(string)
  }))
  validation {
    condition     = length(var.applications) > 0 && alltrue([for app in var.applications : startswith(app.client_uri, "https://")])
    error_message = "At least one application is required, and every client_uri must be an HTTPS URL."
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

variable "additional_identity_providers" {
  description = "Other OpenID providers whose users can sign in, with the client URI for each of their client IDs"
  type = list(object({
    issuer         = string
    clients        = map(string)
    accountClaim   = optional(string, "sub")
    requiredClaims = optional(map(string), {})
  }))
  default = []
}

variable "accept_any_identity_provider" {
  description = "Accept users of every OpenID provider that their identifier document names, as in open LWS ecosystems"
  type        = bool
  default     = false
}

variable "use_verified_permissions" {
  description = "Enforce grants with Amazon Verified Permissions instead of directly from the table"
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

variable "signing_keys" {
  description = "ARNs of RSA signing keys to use instead of the keys of this module, for `identity` and `access`"
  type        = map(string)
  default     = {}
}

variable "previous_signing_keys" {
  description = "ARNs of earlier KMS keys to keep publishing during key rotation, for `identity` and `access`"
  type        = map(list(string))
  default     = {}
}

variable "requests_per_second" {
  type    = number
  default = 50
}

variable "log_retention_days" {
  type    = number
  default = 365
}

variable "deletion_protection" {
  description = "Protects the user pool and the table against deletion"
  type        = bool
  default     = true
}

variable "create_storage_server" {
  description = "Create a storage server on S3. Set this to false if you protect a storage server of your own"
  type        = bool
  default     = true
}

variable "storage_origin" {
  description = "Origin of the storage server if you put a custom domain in front of it. The URIs of storages and all their resources start with it"
  type        = string
  default     = null
}

variable "recovery_days" {
  description = "How long deleted content can still be recovered by an operator"
  type        = number
  default     = 30
  validation {
    condition     = var.recovery_days >= 1 && var.recovery_days <= 35
    error_message = "Choose 1 to 35 days."
  }
}
