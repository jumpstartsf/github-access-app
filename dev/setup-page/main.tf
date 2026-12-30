# A copy that is set up as a new company's is: it starts with no GitHub app, and has
# the setup page. .github/workflows/setup-page.yml puts it up and takes it down, when a
# person wants to try the page. It has its own state, so it never holds up a release.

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

module "access" {
  source = "../../module"

  name                 = "aws-dev-github-access-new"
  github               = { org = "jumpstartsf" }
  setup_page           = true
  functions            = { read_settings = {} }
  only_repositories    = ["github-access-app-test"]
  permissions_boundary = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:policy/aws-org-workload-boundary-policy"
}

output "setup_url" {
  description = "Safe in public logs: only an owner of the organization can do anything there."
  value       = module.access.setup_url
}

output "app_id" {
  value = module.access.app_id
}
