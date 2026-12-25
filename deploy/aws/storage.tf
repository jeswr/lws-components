# The storage server: content in S3, and its metadata in a table of its own

locals {
  storage_count  = var.create_storage_server ? 1 : 0
  storage_origin = var.create_storage_server ? coalesce(var.storage_origin, aws_apigatewayv2_api.this["storage"].api_endpoint) : null

  storage_environment = var.create_storage_server ? {
    ORIGIN               = local.storage_origin
    AUTHORIZATION_SERVER = local.access_origin
    CONTENT_TABLE_NAME   = aws_dynamodb_table.content[0].name
    BUCKET_NAME          = aws_s3_bucket.content[0].id
    POLICY_STORE_ID      = local.policy_store_id
  } : {}
}

resource "aws_dynamodb_table" "content" {
  count                       = local.storage_count
  name                        = "${var.name}-content"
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
    enabled                 = true
    recovery_period_in_days = var.recovery_days
  }
  server_side_encryption {
    enabled = true
  }
}

resource "aws_s3_bucket" "content" {
  count         = local.storage_count
  bucket_prefix = "${var.name}-content-"
  force_destroy = !var.deletion_protection
}

resource "aws_s3_bucket_public_access_block" "content" {
  count                   = local.storage_count
  bucket                  = aws_s3_bucket.content[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

data "aws_iam_policy_document" "bucket" {
  count = local.storage_count
  statement {
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.content[0].arn, "${aws_s3_bucket.content[0].arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "content" {
  count      = local.storage_count
  bucket     = aws_s3_bucket.content[0].id
  policy     = data.aws_iam_policy_document.bucket[0].json
  depends_on = [aws_s3_bucket_public_access_block.content]
}

# Deleted content can be recovered for some days, together with the point-in-time recovery of the table.
# The storage server can not remove those earlier versions

resource "aws_s3_bucket_versioning" "content" {
  count  = local.storage_count
  bucket = aws_s3_bucket.content[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "content" {
  count  = local.storage_count
  bucket = aws_s3_bucket.content[0].id
  rule {
    id     = "remove-deleted-content"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = var.recovery_days
    }
    expiration {
      expired_object_delete_marker = true
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
  depends_on = [aws_s3_bucket_versioning.content]
}

# Browsers are redirected to signed URLs for large content. The signature protects it, not the origin of the page
resource "aws_s3_bucket_cors_configuration" "content" {
  count  = local.storage_count
  bucket = aws_s3_bucket.content[0].id
  cors_rule {
    allowed_methods = ["GET", "HEAD"]
    allowed_origins = ["*"]
    allowed_headers = ["*"]
    expose_headers  = ["Accept-Ranges", "Content-Length", "Content-Range", "ETag"]
    max_age_seconds = 3600
  }
}

data "aws_iam_policy_document" "storage" {
  count = local.storage_count

  # Storages and grants: read only
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.this.arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = ["storage", "AccessGrant|*"]
    }
  }
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.content[0].arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
    resources = ["${aws_s3_bucket.content[0].arn}/*"]
  }
  # Without this, S3 answers "access denied" instead of "not found"
  statement {
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.content[0].arn]
  }
  dynamic "statement" {
    for_each = var.use_verified_permissions ? [1] : []
    content {
      actions   = ["verifiedpermissions:IsAuthorized"]
      resources = [aws_verifiedpermissions_policy_store.this[0].arn]
    }
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [local.log_groups]
  }
}

resource "aws_iam_role_policy" "storage" {
  count  = local.storage_count
  role   = aws_iam_role.this["storage"].id
  policy = data.aws_iam_policy_document.storage[0].json
}
