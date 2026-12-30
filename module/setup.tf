# The setup page: a client creates and installs their GitHub app with two clicks, and its
# key goes from GitHub into the KMS key above. Only there while there is no app: the apply
# after the setup removes it. setup_page = false leaves it out.
#
# Its URL is public, because the client's browser and GitHub's redirect have to reach it.
# What limits it: KMS takes one key and never another, the page takes only an app that
# github.org owns, and its role can load the key but not sign with it.

locals {
  setup_name = "${var.name}-setup"
}

data "archive_file" "setup" {
  for_each         = local.setup
  type             = "zip"
  output_path      = "${path.module}/build/setup.zip"
  output_file_mode = "0644"

  dynamic "source" {
    for_each = fileset("${path.module}/src", "*.mjs")
    content {
      filename = source.value
      content  = file("${path.module}/src/${source.value}")
    }
  }
}

resource "aws_iam_role" "setup" {
  for_each             = local.setup
  name                 = "${local.setup_name}-role"
  description          = "The GitHub access app's setup page. It loads the app's key into KMS, once."
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "setup" {
  for_each = local.setup
  name     = "run"
  role     = aws_iam_role.setup[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.setup[each.key].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["kms:DescribeKey", "kms:GetParametersForImport", "kms:ImportKeyMaterial"]
        Resource = local.setup_key
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:PutParameter", "ssm:GetParameterHistory"]
        Resource = local.app_parameter_arn
      },
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = local.setup_check
      },
    ]
  })
}

locals {
  setup_key = aws_kms_external_key.this[var.keys[length(var.keys) - 1]].arn
  # One function's check proves the app, its key and the install.
  setup_check = try(aws_lambda_alias.live[contains(keys(var.functions), "read_settings") ? "read_settings" : keys(var.functions)[0]].arn, null)
}

# Stays after the page is gone: it says when the app was set up.
resource "aws_cloudwatch_log_group" "setup" {
  for_each          = toset(var.setup_page && var.github.app_id == null ? ["page"] : [])
  name              = "/aws/lambda/${local.setup_name}-fn"
  retention_in_days = var.log_days
  tags              = var.tags
}

resource "aws_lambda_function" "setup" {
  for_each         = local.setup
  function_name    = "${local.setup_name}-fn"
  description      = "The page that creates the GitHub app and loads its key into KMS. Removed once there is an app."
  role             = aws_iam_role.setup[each.key].arn
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  handler          = "setup.handler"
  filename         = data.archive_file.setup[each.key].output_path
  source_code_hash = data.archive_file.setup[each.key].output_base64sha256
  timeout          = 60
  memory_size      = 256
  tags             = var.tags

  environment {
    variables = {
      ORG           = var.github.org
      KEY           = local.setup_key
      APP_PARAMETER = local.app_parameter
      CHECK         = local.setup_check
    }
  }

  depends_on = [aws_iam_role_policy.setup]
}

resource "aws_lambda_function_url" "setup" {
  for_each           = local.setup
  function_name      = aws_lambda_function.setup[each.key].function_name
  authorization_type = "NONE"
}
