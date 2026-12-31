# One GitHub app per company, with its private key in the company's own AWS.
#
#   <name>-<function>-fn   one Lambda function for each job. Its permissions on
#                          GitHub are fixed in src/functions.mjs
#   <name>-<key>-kms       the app's private key. It signs, and can't be copied
#
# AWS decides who may call which function: callers get lambda:InvokeFunction on
# the function's "live" alias, and nothing else here.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  region     = data.aws_region.current.region

  descriptions = {
    read_settings      = "Gives a token that reads the settings of the organization and its repos, without code, for Terraform plans."
    change_settings    = "Gives a token that changes the organization's settings and repos, for Terraform applies."
    add_runner         = "Adds a runner for one job to the machine that asks, with that machine's labels only, and removes it."
    manage_runners     = "Gives a token that adds and removes the organization's self-hosted runners, for the machines that run them."
    read_activity      = "Gives a token that reads runs, pull requests, code, runners and billing, for a service that watches them."
    move_waiting_jobs  = "Asks a repo's own workflow to run a waiting run's jobs on GitHub's runners. Gives no token."
    read_security      = "Gives a token that reads who owns the organization, its apps and how its repos are protected, for a SIEM."
    set_webhook        = "Points the app's webhook at a SIEM's receiver. Gives nothing back."
    open_pull_request  = "Opens a pull request on a jumpstart/ branch, updates it, or closes it. Gives no token, and can't merge."
    merge_pull_request = "Merges a pull request that open_pull_request opened, once every check has passed."
    request_access     = "Files a request for access as an issue, and reads the config and requests that a page for them shows. Gives no token, and no access."
    tag_release        = "Tags and publishes a release of a commit on main, or of an approved hotfix. Gives no token."
  }
  slugs = { for f in keys(var.functions) : f => replace(f, "_", "-") }

  callers = { for c in flatten([
    for f, v in var.functions : [for role in v.callers : { function = f, role = role }]
  ]) : "${c.function}/${c.role}" => c }
  jobs = { for f, v in var.functions : f => v.jobs if length(v.jobs) > 0 }
  # The repos whose jobs may release. A subject may have GitHub's IDs in it: repo:acme@1/web@2:...
  job_repositories = distinct([for j in try(local.jobs["tag_release"], []) : regex("^repo:[^/]+/([^:@]+)", j)[0]])
  # Every function that takes partners has the same ones (variables.tf).
  partners          = try([for v in values(var.functions) : v.partners if length(v.partners) > 0][0], [])
  partner_functions = [for f, v in var.functions : f if length(v.partners) > 0]
  # Both of its functions have the same ones.
  siem           = try([for v in values(var.functions) : v.accounts if length(v.accounts) > 0][0], [])
  siem_functions = [for f, v in var.functions : f if length(v.accounts) > 0]
  # Each machine calls one function.
  machines          = merge([for f, v in var.functions : { for name, certificate in v.machines : name => { function = f, certificate = certificate } }]...)
  machine_functions = { for f, v in var.functions : f => { manage_runners = "machine", request_access = "page" }[f] if length(v.machines) > 0 && f != "add_runner" }
  # These have a role and an alias each, so the function knows which one asks.
  runner_machines = toset([for name, m in local.machines : name if m.function == "add_runner"])

  # The setup page saves the app's ID in this parameter. Terraform only looks.
  # AWS keeps names that start with aws for itself, and var.name often does.
  look_up_app       = var.github.app_id == null
  app_parameter     = "/github-access/${var.name}/app-id"
  app_parameter_arn = "arn:${local.partition}:ssm:${local.region}:${local.account_id}:parameter${local.app_parameter}"
  saved_app_ids     = local.look_up_app ? zipmap(data.aws_ssm_parameters_by_path.app[0].names, nonsensitive(data.aws_ssm_parameters_by_path.app[0].values)) : {}
  app_id            = local.look_up_app ? try(tonumber(local.saved_app_ids[local.app_parameter]), null) : var.github.app_id

  # The page is there only while there is no app. It checks the app with a function.
  setup = var.setup_page && local.app_id == null && length(var.functions) > 0 ? { page = true } : {}
}

data "aws_ssm_parameters_by_path" "app" {
  count = local.look_up_app ? 1 : 0
  path  = "/github-access/${var.name}"
}

# ---- The key -------------------------------------------------------------------
# Terraform makes the place for it. The setup page or setup/import-key.sh loads the key,
# so it is never in Terraform's state.

resource "aws_kms_external_key" "this" {
  for_each                = toset(var.keys)
  description             = "Signs in to GitHub as the ${var.github.org} organization's Jumpstart app."
  key_spec                = "RSA_2048"
  key_usage               = "SIGN_VERIFY"
  deletion_window_in_days = 30
  tags                    = var.tags

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "Account"
        Effect    = "Allow"
        Principal = { AWS = "arn:${local.partition}:iam::${local.account_id}:root" }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        # Admins of this account included.
        Sid       = "OnlyTheFunctionsSign"
        Effect    = "Deny"
        Principal = "*"
        Action    = "kms:Sign"
        Resource  = "*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [for r in aws_iam_role.this : r.arn] } }
      },
    ]
  })
}

resource "aws_kms_alias" "this" {
  for_each      = aws_kms_external_key.this
  name          = "alias/${var.name}-${each.key}-kms"
  target_key_id = each.value.id
}

# ---- Functions -----------------------------------------------------------------

data "archive_file" "code" {
  type             = "zip"
  output_path      = "${path.module}/build/code.zip"
  output_file_mode = "0644"

  dynamic "source" {
    for_each = setsubtract(fileset("${path.module}/src", "*.mjs"), ["setup.mjs"])
    content {
      filename = source.value
      content  = file("${path.module}/src/${source.value}")
    }
  }
}

resource "aws_iam_role" "this" {
  for_each             = local.slugs
  name                 = "${var.name}-${each.value}-role"
  description          = "The GitHub access app's ${each.value} function."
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

resource "aws_iam_role_policy" "this" {
  for_each = local.slugs
  name     = "run"
  role     = aws_iam_role.this[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.this[each.key].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "kms:DescribeKey"
        Resource = [for k in var.keys : aws_kms_external_key.this[k].arn]
      },
      {
        Effect    = "Allow"
        Action    = "kms:Sign"
        Resource  = [for k in var.keys : aws_kms_external_key.this[k].arn]
        Condition = { StringEquals = { "kms:SigningAlgorithm" = "RSASSA_PKCS1_V1_5_SHA_256" } }
      },
      ], local.look_up_app ? [{
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = local.app_parameter_arn
    }] : [])
  })
}

resource "aws_cloudwatch_log_group" "this" {
  for_each          = local.slugs
  name              = "/aws/lambda/${var.name}-${each.value}-fn"
  retention_in_days = var.log_days
  tags              = var.tags
}

resource "aws_lambda_function" "this" {
  for_each         = local.slugs
  function_name    = "${var.name}-${each.value}-fn"
  description      = local.descriptions[each.key]
  role             = aws_iam_role.this[each.key].arn
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256
  timeout          = 60
  memory_size      = 256
  publish          = true
  tags             = var.tags

  environment {
    variables = merge({
      FUNCTION     = each.key
      ORG          = var.github.org
      APP_ID       = local.app_id == null ? "" : tostring(local.app_id)
      KEYS         = join(",", [for k in var.keys : aws_kms_external_key.this[k].arn])
      REPOSITORIES = join(",", var.only_repositories)
      }, each.key == "tag_release" && length(var.functions[each.key].callers) == 0 ? {
      JOB_REPOSITORIES = jsonencode({ for r in local.job_repositories : r => distinct(concat([r], lookup(var.functions[each.key].releases, r, []))) })
      } : {}, each.key == "add_runner" ? {
      MACHINES = jsonencode(var.functions[each.key].labels)
      } : {}, local.look_up_app ? {
      APP_PARAMETER = local.app_parameter # read only while APP_ID is empty
    } : {})
  }

  depends_on = [aws_iam_role_policy.this]
}

# ---- A new version proves itself first -----------------------------------------
# Each change makes a new version, which "candidate" points to at once. Then the
# check gets a real token with it. Only if that works does "live", which callers
# use, move to it. If not, the apply fails and the old version stays live.

resource "aws_lambda_alias" "candidate" {
  for_each         = local.slugs
  name             = "candidate"
  description      = "The newest version, being checked."
  function_name    = aws_lambda_function.this[each.key].function_name
  function_version = aws_lambda_function.this[each.key].version
}

resource "aws_lambda_invocation" "check" {
  for_each        = local.slugs
  function_name   = aws_lambda_function.this[each.key].function_name
  qualifier       = aws_lambda_alias.candidate[each.key].name
  lifecycle_scope = "CRUD" # a new version changes the input, which runs it again
  input = jsonencode({
    check   = true
    deploy  = true
    version = aws_lambda_alias.candidate[each.key].function_version
  })
}

resource "aws_lambda_alias" "live" {
  for_each         = local.slugs
  name             = "live"
  description      = "The version callers use. It moves only after the check passes."
  function_name    = aws_lambda_function.this[each.key].function_name
  function_version = aws_lambda_function.this[each.key].version

  depends_on = [aws_lambda_invocation.check]
}

# ---- Who may call them ---------------------------------------------------------

resource "aws_iam_role_policy" "caller" {
  for_each = local.callers
  name     = "${var.name}-${local.slugs[each.value.function]}"
  role     = each.value.role
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_alias.live[each.value.function].arn
    }]
  })
}

# GitHub Actions jobs share a role for each function, which can do nothing else.
resource "aws_iam_role" "job" {
  for_each             = local.jobs
  name                 = "${var.name}-${local.slugs[each.key]}-job-role"
  description          = "GitHub Actions jobs call the GitHub access app's ${local.slugs[each.key]} function with it."
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = "arn:${local.partition}:iam::${local.account_id}:oidc-provider/token.actions.githubusercontent.com" }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = { StringEquals = {
        "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub" = each.value
      } }
    }]
  })
}

resource "aws_iam_role_policy" "job" {
  for_each = local.jobs
  name     = "call"
  role     = aws_iam_role.job[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_alias.live[each.key].arn
    }]
  })
}

# A partner's own role takes this one on, with the external ID it uses for this company
# alone, so its service can't be talked into acting on one customer for another.
resource "aws_iam_role" "partner" {
  count                = length(local.partners) > 0 ? 1 : 0
  name                 = "${var.name}-partner-role"
  description          = "Partners call the GitHub access app with it: ${join(", ", [for f in local.partner_functions : local.slugs[f]])}. It can do nothing else."
  max_session_duration = 3600
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [for p in local.partners : {
      Effect    = "Allow"
      Principal = { AWS = p.role_arn }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "sts:ExternalId" = p.external_id } }
    }]
  })
}

resource "aws_iam_role_policy" "partner" {
  count = length(aws_iam_role.partner)
  name  = "call"
  role  = aws_iam_role.partner[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = [for f in local.partner_functions : aws_lambda_alias.live[f].arn]
    }]
  })
}

# A role in another account of this company's takes this one on. AWS checks that role's
# name when it calls, so it can be made later than this.
resource "aws_iam_role" "siem" {
  count                = length(local.siem) > 0 ? 1 : 0
  name                 = "${var.name}-siem-role"
  description          = "The SIEM in another account calls the GitHub access app with it: ${join(", ", [for f in local.siem_functions : local.slugs[f]])}. It can do nothing else."
  max_session_duration = 3600
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [for arn in local.siem : {
      Effect    = "Allow"
      Principal = { AWS = "arn:${local.partition}:iam::${split(":", arn)[4]}:root" }
      Action    = "sts:AssumeRole"
      Condition = { ArnEquals = { "aws:PrincipalArn" = arn } }
    }]
  })
}

resource "aws_iam_role_policy" "siem" {
  count = length(aws_iam_role.siem)
  name  = "call"
  role  = aws_iam_role.siem[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = [for f in local.siem_functions : aws_lambda_alias.live[f].arn]
    }]
  })
}

# ---- Machines outside AWS ------------------------------------------------------
# Each has a certificate authority of its own, whose key it threw away after signing
# itself with it once. So AWS trusts that one machine, and nothing on it opens anything
# else. Taking a machine off the list ends its access.

resource "aws_rolesanywhere_trust_anchor" "machine" {
  for_each = local.machines
  name     = "${var.name}-${each.key}-machine"
  enabled  = true
  tags     = var.tags
  source {
    source_type = "CERTIFICATE_BUNDLE"
    source_data {
      x509_certificate_data = join("\n", concat(["-----BEGIN CERTIFICATE-----"], regexall(".{1,64}", each.value.certificate), ["-----END CERTIFICATE-----", ""]))
    }
  }
}

resource "aws_iam_role" "machine" {
  for_each             = local.machine_functions
  name                 = "${var.name}-${each.value}-role"
  description          = "Machines outside AWS call the GitHub access app's ${local.slugs[each.key]} function with it, and can do nothing else."
  max_session_duration = 3600
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "rolesanywhere.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"]
      Condition = {
        ArnEquals    = { "aws:SourceArn" = [for name, a in aws_rolesanywhere_trust_anchor.machine : a.arn if local.machines[name].function == each.key] }
        StringEquals = { "aws:SourceAccount" = local.account_id }
      }
    }]
  })
}

resource "aws_iam_role_policy" "machine" {
  for_each = aws_iam_role.machine
  name     = "call"
  role     = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_alias.live[each.key].arn
    }]
  })
}

resource "aws_rolesanywhere_profile" "machine" {
  for_each         = aws_iam_role.machine
  name             = "${var.name}-${local.machine_functions[each.key]}s"
  enabled          = true
  role_arns        = [each.value.arn]
  duration_seconds = 900
  tags             = var.tags
}

# A machine that adds runners has all of this to itself. Its role calls only the alias with
# its name, and the function goes by that name.
resource "aws_lambda_alias" "machine" {
  for_each         = local.runner_machines
  name             = "machine-${each.key}"
  description      = "The live version, for the machine ${each.key}."
  function_name    = aws_lambda_function.this["add_runner"].function_name
  function_version = aws_lambda_function.this["add_runner"].version

  depends_on = [aws_lambda_invocation.check]
}

resource "aws_iam_role" "runner" {
  for_each             = local.runner_machines
  name                 = "${var.name}-${each.key}-role"
  description          = "The machine ${each.key} adds its own runners with it, and can do nothing else."
  max_session_duration = 3600
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "rolesanywhere.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"]
      Condition = {
        ArnEquals    = { "aws:SourceArn" = aws_rolesanywhere_trust_anchor.machine[each.key].arn }
        StringEquals = { "aws:SourceAccount" = local.account_id }
      }
    }]
  })
}

resource "aws_iam_role_policy" "runner" {
  for_each = local.runner_machines
  name     = "call"
  role     = aws_iam_role.runner[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_alias.machine[each.key].arn
    }]
  })
}

resource "aws_rolesanywhere_profile" "runner" {
  for_each         = local.runner_machines
  name             = "${var.name}-${each.key}-runners"
  enabled          = true
  role_arns        = [aws_iam_role.runner[each.key].arn]
  duration_seconds = 900
  tags             = var.tags
}

# ---- The hourly check ----------------------------------------------------------
# Gets a real token and gives it back. Fails within the hour when someone deletes
# the key, uninstalls the app or takes a permission away. A rule each, because one
# takes only five functions.

resource "aws_cloudwatch_event_rule" "check" {
  for_each            = local.slugs
  name                = "${var.name}-${each.value}-rule"
  description         = "Checks every hour that the ${each.value} function still works."
  schedule_expression = "rate(1 hour)"
  tags                = var.tags
}

resource "aws_cloudwatch_event_target" "check" {
  for_each  = { for f, slug in local.slugs : f => slug if local.app_id != null }
  rule      = aws_cloudwatch_event_rule.check[each.key].name
  target_id = each.value
  arn       = aws_lambda_alias.live[each.key].arn
  input     = jsonencode({ check = true })
}

resource "aws_lambda_permission" "check" {
  for_each      = local.slugs
  statement_id  = "HourlyCheck"
  function_name = aws_lambda_function.this[each.key].function_name
  qualifier     = aws_lambda_alias.live[each.key].name
  action        = "lambda:InvokeFunction"
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.check[each.key].arn
}

# A failed check is tried twice more within three minutes, so one bad moment at
# GitHub isn't an alarm.
resource "aws_cloudwatch_metric_alarm" "errors" {
  for_each            = local.slugs
  alarm_name          = "${var.name}-${each.value}-errors-alarm"
  alarm_description   = "The GitHub access app's ${each.value} function is failing. Its log group /aws/lambda/${var.name}-${each.value}-fn says why, and what to do."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.this[each.key].function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "ignore" # stays as it is until the next hourly check
  alarm_actions       = var.alarm_actions
  ok_actions          = var.alarm_actions
  tags                = var.tags
}
