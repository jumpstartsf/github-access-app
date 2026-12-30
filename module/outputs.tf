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
