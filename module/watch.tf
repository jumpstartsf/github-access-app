# ---- Changes made by hand --------------------------------------------------------
# Whoever can change the functions, the key or their roles can act as the app. So when
# anyone but the roles in var.deployers does, an alarm goes off, and a log says who did what.
# AWS's trail of the account tells EventBridge, usually within a few minutes. Reads aren't in it.

locals {
  watched = length(var.deployers) > 0
  # The setup page loads the key, and is gone after that.
  may_change = concat(var.deployers, length(local.setup) > 0 ? ["${local.setup_name}-role"] : [])
  # Someone else's role, or no role at all, such as a user or the account's root.
  by_hand = { "$or" = [
    { userIdentity = { sessionContext = { sessionIssuer = { userName = [{ anything-but = local.may_change }] } } } },
    { userIdentity = { sessionContext = { sessionIssuer = { userName = [{ exists = false }] } } } },
  ] }
  # Calls of the functions can be in the trail too, and are no change.
  a_change = merge(local.by_hand, { eventCategory = ["Management"] })
  ours     = [{ wildcard = "*${var.name}-*" }]

  changes = { for what, pattern in {
    functions = { source = ["aws.lambda"], detail = merge(local.a_change, { requestParameters = { functionName = local.ours } }) }
    keys      = { source = ["aws.kms"], detail = merge(local.a_change, { resources = { ARN = [for k in aws_kms_external_key.this : k.arn] } }) }
    roles     = { source = ["aws.iam"], detail = merge(local.a_change, { requestParameters = { roleName = [{ prefix = "${var.name}-" }] } }) }
    machines  = { source = ["aws.rolesanywhere"], detail = merge(local.a_change, { eventName = [{ anything-but = ["CreateSession"] }] }) }
    # Turning this watch off, or the hourly check.
    rules  = { source = ["aws.events"], detail = merge(local.a_change, { requestParameters = { "$or" = [{ name = local.ours }, { rule = local.ours }] } }) }
    alarms = { source = ["aws.monitoring"], detail = merge(local.a_change, { requestParameters = { "$or" = [{ alarmName = local.ours }, { alarmNames = local.ours }] } }) }
    logs   = { source = ["aws.logs"], detail = merge(local.a_change, { requestParameters = { logGroupName = local.ours } }) }
  } : what => jsonencode(merge({ "detail-type" = ["AWS API Call via CloudTrail"] }, pattern)) if local.watched }
  # AWS tells about changes to roles only in this region.
  iam_region  = "us-east-1"
  iam_is_away = local.watched && local.region != local.iam_region ? { roles = true } : {}
}

resource "aws_cloudwatch_event_rule" "changes" {
  for_each      = local.changes
  name          = "${var.name}-changed-${each.key}-rule"
  description   = "Someone other than ${join(", ", var.deployers)} changed the GitHub access app's ${each.key}."
  event_pattern = each.value
  tags          = var.tags
}

resource "aws_cloudwatch_event_target" "changes" {
  for_each  = local.changes
  rule      = aws_cloudwatch_event_rule.changes[each.key].name
  target_id = "log"
  arn       = aws_cloudwatch_log_group.changes[0].arn

  depends_on = [aws_cloudwatch_log_resource_policy.changes]
}

resource "aws_cloudwatch_log_group" "changes" {
  count             = local.watched ? 1 : 0
  name              = "/aws/events/${var.name}-changes"
  retention_in_days = var.log_days
  tags              = var.tags
}

resource "aws_cloudwatch_log_resource_policy" "changes" {
  count       = local.watched ? 1 : 0
  policy_name = "${var.name}-changes"
  policy_document = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = ["events.amazonaws.com", "delivery.logs.amazonaws.com"] }
      Action    = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource  = "${aws_cloudwatch_log_group.changes[0].arn}:*"
    }]
  })
}

resource "aws_cloudwatch_log_metric_filter" "changes" {
  count          = local.watched ? 1 : 0
  name           = "${var.name}-changes"
  log_group_name = aws_cloudwatch_log_group.changes[0].name
  pattern        = ""

  metric_transformation {
    namespace = "GitHubAccess"
    name      = "${var.name}-changes"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "changes" {
  count               = local.watched ? 1 : 0
  alarm_name          = "${var.name}-changed-by-hand-alarm"
  alarm_description   = "Someone other than ${join(", ", var.deployers)} changed the GitHub access app in AWS. Its log group /aws/events/${var.name}-changes says who, and what they did. If you don't know why, treat the app's key as leaked: https://github.com/jumpstartsf/github-access-app/blob/main/docs/looking-after-it.md#someone-changed-it-by-hand"
  namespace           = aws_cloudwatch_log_metric_filter.changes[0].metric_transformation[0].namespace
  metric_name         = aws_cloudwatch_log_metric_filter.changes[0].metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
  tags                = var.tags
}

# From us-east-1 to the region the rest is in.
resource "aws_cloudwatch_event_rule" "forward" {
  for_each      = local.iam_is_away
  region        = local.iam_region
  name          = "${var.name}-changed-${each.key}-rule"
  description   = "Passes on to ${local.region} that someone changed the GitHub access app's roles."
  event_pattern = local.changes[each.key]
  tags          = var.tags
}

resource "aws_cloudwatch_event_target" "forward" {
  for_each  = local.iam_is_away
  region    = local.iam_region
  rule      = aws_cloudwatch_event_rule.forward[each.key].name
  target_id = local.region
  arn       = "arn:${local.partition}:events:${local.region}:${local.account_id}:event-bus/default"
  role_arn  = aws_iam_role.forward[each.key].arn
}

resource "aws_iam_role" "forward" {
  for_each             = local.iam_is_away
  name                 = "${var.name}-changes-role"
  description          = "Passes on to ${local.region} that someone changed the GitHub access app's roles."
  permissions_boundary = var.permissions_boundary
  tags                 = var.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "forward" {
  for_each = local.iam_is_away
  name     = "forward"
  role     = aws_iam_role.forward[each.key].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "events:PutEvents", Resource = "arn:${local.partition}:events:${local.region}:${local.account_id}:event-bus/default" }]
  })
}
