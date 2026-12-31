output "functions" {
  description = "What to call for each function: the ARN of its live version."
  value       = { for f, a in aws_lambda_alias.live : f => a.arn }
}

output "not_ready" {
  description = "Whether the app's ID or key was still missing when this version was deployed."
  value       = anytrue([for c in aws_lambda_invocation.check : can(jsondecode(c.result).waiting)])
}

output "key_aliases" {
  description = "Where setup/import-key.sh loads the app's key, oldest first."
  value       = [for k in var.keys : aws_kms_alias.this[k].name]
}

output "job_roles" {
  description = "For each function with jobs, the ARN of the role they sign in to AWS with."
  value       = { for f, r in aws_iam_role.job : f => r.arn }
}

output "partner_role" {
  description = "The ARN of the role partners call their functions with, or null without partners."
  value       = one(aws_iam_role.partner[*].arn)
}

output "siem_role" {
  description = "The ARN of the role that accounts call their functions with, or null without any."
  value       = one(aws_iam_role.siem[*].arn)
}

output "app_id" {
  description = "The app's ID: github.app_id, or the one the setup page saved. null while there is no app."
  value       = local.app_id
}

output "setup_url" {
  description = "Where an owner of the organization creates and installs the app. null without a setup page, and once there is an app."
  value       = one([for u in aws_lambda_function_url.setup : u.function_url])
}

output "machines" {
  description = "For each machine, the settings it signs in with (clients/machine.py). None of it is secret."
  value = { for name, a in aws_rolesanywhere_trust_anchor.machine : name => join(",", concat([local.region, a.arn], contains(local.runner_machines, name) ? [
    aws_rolesanywhere_profile.runner[name].arn, aws_iam_role.runner[name].arn, "${aws_lambda_alias.machine[name].function_name}:${aws_lambda_alias.machine[name].name}",
    ] : [
    aws_rolesanywhere_profile.machine[local.machines[name].function].arn, aws_iam_role.machine[local.machines[name].function].arn, aws_lambda_function.this[local.machines[name].function].function_name,
  ])) }
}
