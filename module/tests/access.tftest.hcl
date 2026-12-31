mock_provider "aws" {
  mock_data "aws_caller_identity" { defaults = { account_id = "111122223333" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
  mock_data "aws_region" { defaults = { region = "us-west-2" } }
  mock_data "aws_ssm_parameters_by_path" { defaults = { names = [], values = [] } }
  mock_resource "aws_lambda_function_url" { defaults = { function_url = "https://abc.lambda-url.us-west-2.on.aws/" } }
  mock_resource "aws_iam_role" { defaults = { arn = "arn:aws:iam::111122223333:role/mock" } }
  mock_resource "aws_kms_external_key" { defaults = { arn = "arn:aws:kms:us-west-2:111122223333:key/mock" } }
  mock_resource "aws_lambda_alias" { defaults = { arn = "arn:aws:lambda:us-west-2:111122223333:function:mock:live" } }
  mock_resource "aws_rolesanywhere_trust_anchor" { defaults = { arn = "arn:aws:rolesanywhere:us-west-2:111122223333:trust-anchor/mock" } }
  mock_resource "aws_rolesanywhere_profile" { defaults = { arn = "arn:aws:rolesanywhere:us-west-2:111122223333:profile/mock" } }
  mock_resource "aws_cloudwatch_event_rule" { defaults = { arn = "arn:aws:events:us-west-2:111122223333:rule/mock" } }
  mock_resource "aws_cloudwatch_log_group" { defaults = { arn = "arn:aws:logs:us-west-2:111122223333:log-group:mock" } }
  mock_resource "aws_lambda_invocation" { defaults = { result = "{\"ok\":true,\"waiting\":\"key\"}" } }
}

variables {
  github = { org = "acme", app_id = 123 }
  functions = {
    read_settings   = { callers = ["plan-role"] }
    change_settings = { callers = ["apply-role"] }
  }
}

run "each_caller_gets_one_function" {
  assert {
    condition     = toset(keys(aws_iam_role_policy.caller)) == toset(["read_settings/plan-role", "change_settings/apply-role"])
    error_message = "Each caller gets only the function it was listed under."
  }
  assert {
    condition     = alltrue([for p in aws_iam_role_policy.caller : jsondecode(p.policy).Statement[0].Action == "lambda:InvokeFunction" && !strcontains(p.policy, "*")])
    error_message = "A caller may invoke one alias and nothing else."
  }
  assert {
    condition     = aws_lambda_function.this["read_settings"].environment[0].variables.FUNCTION == "read_settings"
    error_message = "FUNCTION decides the permissions, so it must match."
  }
}

run "only_the_functions_sign" {
  assert {
    condition = anytrue([for s in jsondecode(aws_kms_external_key.this["1"].policy).Statement :
    s.Effect == "Deny" && s.Action == "kms:Sign" && s.Principal == "*" && can(s.Condition.ArnNotEquals["aws:PrincipalArn"])])
    error_message = "Nobody but the functions may sign, admins included."
  }
}

run "live_waits_for_the_check" {
  assert {
    condition     = jsondecode(aws_lambda_invocation.check["read_settings"].input).deploy == true && aws_lambda_invocation.check["read_settings"].qualifier == "candidate"
    error_message = "The check runs the newest version."
  }
  assert {
    condition     = output.not_ready
    error_message = "The output says when the key is still to be loaded."
  }
}

run "two_keys_while_one_is_replaced" {
  variables { keys = ["1", "2"] }
  assert {
    condition     = output.key_aliases[1] == "alias/aws-mgmt-github-access-2-kms" && length(split(",", aws_lambda_function.this["read_settings"].environment[0].variables.KEYS)) == 2
    error_message = "Both keys work while the new one is loaded."
  }
}

run "before_there_is_an_app" {
  variables { github = { org = "acme" } }
  assert {
    condition     = length(aws_cloudwatch_event_target.check) == 0 && aws_lambda_function.this["read_settings"].environment[0].variables.APP_ID == ""
    error_message = "Without an app there is nothing to check every hour."
  }
}

run "every_function" {
  variables {
    functions = {
      read_settings      = { callers = ["plan-role"] }
      change_settings    = { callers = ["apply-role"] }
      open_pull_request  = { callers = ["api-role", "access-role"] }
      tag_release        = { callers = ["release-role"] }
      manage_runners     = {}
      read_activity      = {}
      merge_pull_request = {}
      move_waiting_jobs  = {}
      read_security      = {}
      set_webhook        = {}
    }
  }
  assert {
    condition     = length(aws_iam_role_policy.caller) == 5 && alltrue([for f in aws_lambda_function.this : length(f.function_name) <= 64 && length(f.description) <= 256])
    error_message = "Each function has its own name, description and callers."
  }
  assert {
    condition     = length(distinct([for r in aws_cloudwatch_event_rule.check : r.name])) == length(aws_lambda_function.this) && alltrue([for r in aws_cloudwatch_event_rule.check : length(r.name) <= 64])
    error_message = "Each function has an hourly check of its own: AWS lets one rule call only five."
  }
}

run "unknown_function" {
  command = plan
  variables { functions = { everything = {} } }
  expect_failures = [var.functions]
}

run "jobs_share_a_role_for_one_function" {
  variables {
    functions = {
      read_settings = { callers = ["plan-role"] }
      tag_release   = { jobs = ["repo:acme/web:environment:release", "repo:acme@1/api@2:environment:release"], releases = { api = ["docs"] } }
    }
  }
  assert {
    condition     = keys(aws_iam_role.job) == ["tag_release"] && aws_iam_role.job["tag_release"].name == "aws-mgmt-github-access-tag-release-job-role"
    error_message = "Only a function with jobs gets a role for them."
  }
  assert {
    condition = jsondecode(aws_iam_role.job["tag_release"].assume_role_policy).Statement[0].Condition == { StringEquals = {
      "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
      "token.actions.githubusercontent.com:sub" = ["repo:acme/web:environment:release", "repo:acme@1/api@2:environment:release"]
    } }
    error_message = "The role trusts those jobs and no others."
  }
  assert {
    condition     = length(jsondecode(aws_iam_role_policy.job["tag_release"].policy).Statement) == 1 && jsondecode(aws_iam_role_policy.job["tag_release"].policy).Statement[0].Action == "lambda:InvokeFunction"
    error_message = "The role calls its function and does nothing else."
  }
  assert {
    condition     = aws_lambda_function.this["tag_release"].environment[0].variables["JOB_REPOSITORIES"] == jsonencode({ web = ["web"], api = ["api", "docs"] })
    error_message = "A job releases its own repo, and the others it is given."
  }
}

run "jobs_of_pull_requests" {
  command = plan
  variables { functions = { tag_release = { jobs = ["repo:acme/web:pull_request"] } } }
  expect_failures = [var.functions]
}

run "jobs_with_a_wildcard" {
  command = plan
  variables { functions = { tag_release = { jobs = ["repo:acme/*:environment:release"] } } }
  expect_failures = [var.functions]
}

run "partners_only_open_pull_requests" {
  variables {
    functions = {
      read_settings     = { callers = ["plan-role"] }
      open_pull_request = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] }
    }
  }
  assert {
    condition = jsondecode(aws_iam_role.partner[0].assume_role_policy).Statement == [{
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::999999999999:role/upkeep-role" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "sts:ExternalId" = "partner-acme-0001" } }
    }]
    error_message = "Only the partner's one role gets in, and only with the external ID for this company."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.partner[0].policy).Statement[*].Resource == [[aws_lambda_alias.live["open_pull_request"].arn]] && jsondecode(aws_iam_role_policy.partner[0].policy).Statement[0].Action == "lambda:InvokeFunction"
    error_message = "A partner calls the function that opens pull requests, and nothing else."
  }
}

run "a_partner_may_be_let_merge_too" {
  variables {
    functions = {
      open_pull_request  = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] }
      merge_pull_request = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] }
    }
  }
  assert {
    condition     = toset(jsondecode(aws_iam_role_policy.partner[0].policy).Statement[0].Resource) == toset([for f in ["open_pull_request", "merge_pull_request"] : aws_lambda_alias.live[f].arn])
    error_message = "The partner's one role calls both functions, and nothing else."
  }
}

run "nobody_merges_what_they_cant_open" {
  command = plan
  variables {
    functions = {
      open_pull_request  = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] }
      merge_pull_request = { partners = [{ role_arn = "arn:aws:iam::888888888888:role/other-role", external_id = "partner-acme-0002" }] }
    }
  }
  expect_failures = [var.functions]
}

run "a_partner_may_only_watch" {
  variables {
    functions = {
      read_activity     = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] }
      move_waiting_jobs = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] }
      open_pull_request = { callers = ["plan-role"] }
    }
  }
  assert {
    condition     = toset(jsondecode(aws_iam_role_policy.partner[0].policy).Statement[0].Resource) == toset([for f in ["read_activity", "move_waiting_jobs"] : aws_lambda_alias.live[f].arn])
    error_message = "A function without partners isn't one they can call."
  }
  assert {
    condition     = jsondecode(aws_iam_role.partner[0].assume_role_policy).Statement[*].Principal.AWS == ["arn:aws:iam::999999999999:role/upkeep-role"]
    error_message = "The partner's one role gets in without open_pull_request too."
  }
}

run "partners_are_the_same_everywhere" {
  command = plan
  variables {
    functions = {
      open_pull_request = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] }
      read_activity     = { partners = [{ role_arn = "arn:aws:iam::888888888888:role/other-role", external_id = "partner-acme-0002" }] }
    }
  }
  expect_failures = [var.functions]
}

run "partners_merge_nothing_without_opening" {
  command = plan
  variables { functions = { merge_pull_request = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] } } }
  expect_failures = [var.functions]
}

run "partners_never_get_a_token_that_can_write" {
  command = plan
  variables { functions = { change_settings = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "partner-acme-0001" }] } } }
  expect_failures = [var.functions]
}

run "a_partner_is_one_role" {
  command = plan
  variables { functions = { open_pull_request = { partners = [{ role_arn = "arn:aws:iam::999999999999:root", external_id = "partner-acme-0001" }] } } }
  expect_failures = [var.functions]
}

run "a_partner_needs_an_external_id" {
  command = plan
  variables { functions = { open_pull_request = { partners = [{ role_arn = "arn:aws:iam::999999999999:role/upkeep-role", external_id = "acme" }] } } }
  expect_failures = [var.functions]
}

run "no_setup_page_when_turned_off" {
  variables {
    github     = { org = "acme" }
    setup_page = false
  }
  assert {
    condition     = length(aws_lambda_function_url.setup) == 0 && output.setup_url == null && output.app_id == null
    error_message = "With setup_page off there is no public URL."
  }
}

run "no_setup_page_with_an_app" {
  assert {
    condition     = length(aws_lambda_function_url.setup) == 0 && length(aws_cloudwatch_log_group.setup) == 0 && length(data.aws_ssm_parameters_by_path.app) == 0 && output.app_id == 123
    error_message = "An app that is set by hand never gets a public URL."
  }
}

run "setup_page_by_default" {
  variables { github = { org = "acme" } }
  assert {
    condition     = output.setup_url == "https://abc.lambda-url.us-west-2.on.aws/" && aws_lambda_function.setup["page"].environment[0].variables.APP_PARAMETER == "/github-access/aws-mgmt-github-access/app-id"
    error_message = "The page is there while there is no app."
  }
  assert {
    condition = toset(flatten([for s in jsondecode(aws_iam_role_policy.setup["page"].policy).Statement : s.Action])) == toset([
      "logs:CreateLogStream", "logs:PutLogEvents", "kms:DescribeKey", "kms:GetParametersForImport", "kms:ImportKeyMaterial", "ssm:PutParameter", "ssm:GetParameterHistory", "lambda:InvokeFunction",
    ])
    error_message = "The page loads the key and saves the ID. It can't sign."
  }
  assert {
    condition     = !contains([for s in data.archive_file.code.source : s.filename], "setup.mjs")
    error_message = "The other functions don't carry the page's code."
  }
}

run "the_apply_after_setup" {
  variables { github = { org = "acme" } }
  override_data {
    target = data.aws_ssm_parameters_by_path.app
    values = { names = ["/github-access/aws-mgmt-github-access/app-id"], values = ["4242"] }
  }
  assert {
    condition     = length(aws_lambda_function_url.setup) == 0 && length(aws_lambda_function.setup) == 0 && output.setup_url == null
    error_message = "Once there is an app, the page goes."
  }
  assert {
    condition     = output.app_id == 4242 && aws_lambda_function.this["read_settings"].environment[0].variables.APP_ID == "4242" && length(aws_cloudwatch_event_target.check) == 2
    error_message = "The functions get the saved ID, and the hourly check starts."
  }
}

run "no_setup_page_without_functions" {
  variables {
    github    = { org = "acme" }
    functions = {}
  }
  assert {
    condition     = output.setup_url == null
    error_message = "The page needs a function to check the app with."
  }
}

run "a_machine_adds_only_its_own_runners" {
  variables {
    functions = {
      add_runner = {
        machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=", laptop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" }
        labels   = { desktop = ["jumpstart-pc"], laptop = ["jumpstart-pc", "jumpstart-gpu"] }
      }
    }
  }
  assert {
    condition     = length(aws_iam_role.machine) == 0 && { for m, r in aws_iam_role.runner : m => r.name } == { desktop = "aws-mgmt-github-access-desktop-role", laptop = "aws-mgmt-github-access-laptop-role" }
    error_message = "Each machine has a role of its own."
  }
  assert {
    condition     = alltrue([for m, p in aws_iam_role_policy.runner : jsondecode(p.policy).Statement == [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_alias.machine[m].arn }]]) && aws_lambda_alias.machine["laptop"].name == "machine-laptop"
    error_message = "A machine calls only the alias with its name."
  }
  assert {
    condition     = jsondecode(aws_lambda_function.this["add_runner"].environment[0].variables["MACHINES"]) == { desktop = ["jumpstart-pc"], laptop = ["jumpstart-pc", "jumpstart-gpu"] }
    error_message = "The function knows each machine's labels."
  }
  assert {
    condition     = endswith(output.machines["desktop"], ",aws-mgmt-github-access-add-runner-fn:machine-desktop")
    error_message = "The output is what clients/machine.py takes."
  }
}

run "a_machine_without_labels" {
  command = plan
  variables { functions = { add_runner = { machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" } } } }
  expect_failures = [var.functions]
}

run "a_machine_with_githubs_own_label" {
  command = plan
  variables { functions = { add_runner = { machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" }, labels = { desktop = ["ubuntu-latest"] } } } }
  expect_failures = [var.functions]
}

run "a_machine_named_like_a_function" {
  command = plan
  variables { functions = { add_runner = { machines = { add-runner = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" }, labels = { add-runner = ["jumpstart-pc"] } } } }
  expect_failures = [var.functions]
}

run "a_machine_signs_in_with_its_own_certificate" {
  variables {
    functions = {
      read_settings  = { callers = ["plan-role"] }
      manage_runners = { machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" } }
    }
  }
  assert {
    condition     = length(aws_rolesanywhere_trust_anchor.machine) == 1 && can(regex("^-----BEGIN CERTIFICATE-----\nMII[^\n]{61}\n(?s:.)*=\n-----END CERTIFICATE-----\n$", aws_rolesanywhere_trust_anchor.machine["desktop"].source[0].source_data[0].x509_certificate_data))
    error_message = "AWS trusts the certificate, written the way it takes one."
  }
  assert {
    condition     = jsondecode(aws_iam_role.machine["manage_runners"].assume_role_policy).Statement[0].Condition.ArnEquals["aws:SourceArn"] == ["arn:aws:rolesanywhere:us-west-2:111122223333:trust-anchor/mock"]
    error_message = "Only the machines on the list get the role, and no other certificate in this account."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.machine["manage_runners"].policy).Statement == [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_alias.live["manage_runners"].arn }]
    error_message = "The role calls one function and does nothing else."
  }
  assert {
    condition     = length(split(",", output.machines["desktop"])) == 5
    error_message = "The output is what clients/machine.py takes."
  }
}

run "each_function_has_its_own_machines" {
  variables {
    functions = {
      manage_runners = { machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" } }
      request_access = { machines = { portal = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" } }
    }
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.machine["request_access"].policy).Statement == [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_alias.live["request_access"].arn }] && aws_iam_role.machine["request_access"].name == "aws-mgmt-github-access-page-role"
    error_message = "A page for access requests can't get a runner's token."
  }
  assert {
    condition     = endswith(output.machines["portal"], aws_lambda_function.this["request_access"].function_name) && endswith(output.machines["desktop"], aws_lambda_function.this["manage_runners"].function_name)
    error_message = "Each machine is told its own function."
  }
}

run "a_machine_has_one_function" {
  command = plan
  variables {
    functions = {
      manage_runners = { machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" } }
      request_access = { machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" } }
    }
  }
  expect_failures = [var.functions]
}

run "no_machines" {
  assert {
    condition     = length(aws_iam_role.machine) == 0 && length(aws_rolesanywhere_profile.machine) == 0 && output.machines == {}
    error_message = "Without machines there is nothing for them."
  }
}

run "machines_only_manage_runners" {
  command = plan
  variables { functions = { change_settings = { machines = { desktop = "MIIBfjCCASWgAwIBAgIUEdgtD3jqZibRPAjPLQ6y2uISaz4wCgYIKoZIzj0EAwIwHDEaMBgGA1UEAwwRZGVza3RvcCBhdXRob3JpdHkwHhcNMjYxMjMwMTExMDQ4WhcNMzYxMjI3MTExMDQ4WjAcMRowGAYDVQQDDBFkZXNrdG9wIGF1dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABE6MxmJt7e1UBGrjjRQlk2e9tkS1ab6cHGLFTsbxjdGwA9xUaMeb9hEAifikuEqyyMlRtGd+ovK37dFWhkH88xyjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBTdVvfXvnxpymneeGOlJ+dVFTJW7DAKBggqhkjOPQQDAgNHADBEAiAcChQ6ozjdLYOJUKGpRcveUsfy3skb7NgoMZ0kpf/RXAIgGlmPcHh1FYxL501yHPrIIWHi0Y1ABszlp4VhQyNS+lE=" } } } }
  expect_failures = [var.functions]
}

run "a_machine_without_a_certificate" {
  command = plan
  variables { functions = { manage_runners = { machines = { desktop = "-----BEGIN PRIVATE KEY-----" } } } }
  expect_failures = [var.functions]
}

run "a_siem_in_another_account" {
  variables {
    functions = {
      read_settings = { callers = ["plan-role"] }
      read_security = { accounts = ["arn:aws:iam::444455556666:role/siem-collect-role"] }
      set_webhook   = { accounts = ["arn:aws:iam::444455556666:role/siem-collect-role"] }
    }
  }
  assert {
    condition = jsondecode(aws_iam_role.siem[0].assume_role_policy).Statement == [{
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::444455556666:root" }
      Action    = "sts:AssumeRole"
      Condition = { ArnEquals = { "aws:PrincipalArn" = "arn:aws:iam::444455556666:role/siem-collect-role" } }
    }]
    error_message = "Only the SIEM's one role gets in."
  }
  assert {
    condition     = toset(jsondecode(aws_iam_role_policy.siem[0].policy).Statement[0].Resource) == toset([for f in ["read_security", "set_webhook"] : aws_lambda_alias.live[f].arn])
    error_message = "It calls the SIEM's functions, and nothing else."
  }
}

run "other_accounts_only_for_the_siem" {
  command = plan
  variables { functions = { change_settings = { accounts = ["arn:aws:iam::444455556666:role/siem-collect-role"] } } }
  expect_failures = [var.functions]
}

run "not_a_whole_account" {
  command = plan
  variables { functions = { read_security = { accounts = ["arn:aws:iam::444455556666:root"] } } }
  expect_failures = [var.functions]
}

run "nobody_watches_without_deployers" {
  assert {
    condition     = length(aws_cloudwatch_event_rule.changes) + length(aws_cloudwatch_event_rule.forward) + length(aws_cloudwatch_metric_alarm.changes) == 0
    error_message = "Without deployers it can't tell a change by hand from an apply."
  }
}

run "an_alarm_for_changes_by_hand" {
  variables { deployers = ["terraform-apply-role"] }
  assert {
    condition = alltrue([for r in aws_cloudwatch_event_rule.changes : jsondecode(r.event_pattern).detail["$or"] == [
      { userIdentity = { sessionContext = { sessionIssuer = { userName = [{ anything-but = ["terraform-apply-role"] }] } } } },
      { userIdentity = { sessionContext = { sessionIssuer = { userName = [{ exists = false }] } } } },
    ] && jsondecode(r.event_pattern).detail.eventCategory == ["Management"]])
    error_message = "Every change by anyone but the deployers counts, also one without a role, and a call of a function never does."
  }
  assert {
    condition     = jsondecode(aws_cloudwatch_event_rule.changes["machines"].event_pattern).detail.eventName == [{ anything-but = ["CreateSession"] }]
    error_message = "A machine that signs in changes nothing."
  }
  assert {
    condition     = aws_cloudwatch_event_rule.forward["roles"].region == "us-east-1" && aws_cloudwatch_event_target.forward["roles"].arn == "arn:aws:events:us-west-2:111122223333:event-bus/default"
    error_message = "Changes to roles are only told in us-east-1, so they are passed on."
  }
  assert {
    condition     = length(aws_cloudwatch_event_target.changes) == length(aws_cloudwatch_event_rule.changes) && aws_cloudwatch_metric_alarm.changes[0].threshold == 1
    error_message = "One change is enough."
  }
}

run "deployers_are_names" {
  command = plan
  variables { deployers = ["arn:aws:iam::111122223333:role/terraform-apply-role"] }
  expect_failures = [var.deployers]
}
