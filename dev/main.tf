# The dev copy: this commit's module in Jumpstart's own dev account, with an app of
# its own ("Jumpstart-sf Dev"). .github/workflows/release.yml deploys it after each
# merge and tests it before the release. Clients never get this folder.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
  backend "s3" {}
}

provider "aws" {
  default_tags {
    tags = { managed-by = "terraform", stack = "github-access-app-dev" }
  }
}

data "aws_caller_identity" "current" {}

locals {
  # Jumpstart-sf Dev's App ID, from its settings page. It isn't a secret.
  app_id = 6462297
}

module "access" {
  source = "../module"

  name   = "aws-dev-github-access"
  github = { org = "jumpstartsf", app_id = local.app_id }
  functions = {
    read_settings     = { callers = ["aws-dev-github-access-test-plan-role"] }
    change_settings   = { callers = ["aws-dev-github-access-test-apply-role"] }
    open_pull_request = { callers = ["aws-dev-github-access-test-changes-role"] }
    tag_release       = { callers = ["aws-dev-github-access-test-release-role"] }
  }
  only_repositories    = ["github-access-app-test"]
  permissions_boundary = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:policy/aws-org-workload-boundary-policy"
}

output "functions" {
  value = module.access.functions
}

output "not_ready" {
  value = module.access.not_ready
}

# A second copy, as a new company gets it: no app yet, and the setup page. A person
# opens setup_url, makes an app and installs it on github-access-app-test. The next
# deploy then removes the page.
module "new" {
  source = "../module"

  name                 = "aws-dev-github-access-new"
  github               = { org = "jumpstartsf" }
  setup_page           = true
  functions            = { read_settings = {} }
  only_repositories    = ["github-access-app-test"]
  permissions_boundary = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:policy/aws-org-workload-boundary-policy"
}

output "setup_url" {
  description = "Safe in public logs: only an owner of the organization can do anything there."
  value       = module.new.setup_url
}
