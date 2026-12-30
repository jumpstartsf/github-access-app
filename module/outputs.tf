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
  description = "The ARN of the role partners open pull requests with, or null without partners."
  value       = one(aws_iam_role.partner[*].arn)
}
