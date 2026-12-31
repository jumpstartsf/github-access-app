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

variable "test_machine" {
  description = "The certificate of the machine that the tests sign in as, from test-machine.sh."
  type        = string
}

variable "spare_machine" {
  description = "The certificate of a second machine, only while rehearse-cut-off.sh runs."
  type        = string
  default     = ""
}

variable "deployer" {
  description = "The role that deploys this. rehearse-cut-off.sh names another, to see that its changes set off the alarm."
  type        = string
  default     = "aws-dev-github-access-deploy-role"
}

locals {
  # Jumpstart-sf Dev's App ID, from its settings page. It isn't a secret.
  app_id = 6462297
}

module "access" {
  source = "../module"

  name   = "aws-dev-github-access"
  github = { org = "jumpstartsf", app_id = local.app_id }
  functions = {
    manage_runners     = { machines = merge({ test = var.test_machine }, var.spare_machine == "" ? {} : { spare = var.spare_machine }) }
    add_runner         = { machines = { tester = var.test_machine }, labels = { tester = ["access-app-test"] } }
    read_settings      = { callers = ["aws-dev-github-access-test-plan-role"] }
    change_settings    = { callers = ["aws-dev-github-access-test-apply-role"] }
    open_pull_request  = { callers = ["aws-dev-github-access-test-changes-role"] }
    merge_pull_request = { callers = ["aws-dev-github-access-test-changes-role"] }
    read_activity      = { callers = ["aws-dev-github-access-test-monitor-role"] }
    move_waiting_jobs  = { callers = ["aws-dev-github-access-test-monitor-role"] }
    read_security      = { callers = ["aws-dev-github-access-test-siem-role"] }
    set_webhook        = { callers = ["aws-dev-github-access-test-siem-role"] }
    request_access     = { callers = ["aws-dev-github-access-test-portal-role"] }
    tag_release        = { callers = ["aws-dev-github-access-test-release-role"] }
  }
  deployers            = [var.deployer]
  keys                 = ["1", "2"] # 2 is for rehearsing a key replacement (docs/looking-after-it.md)
  only_repositories    = ["github-access-app-test"]
  permissions_boundary = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:policy/aws-org-workload-boundary-policy"
}

# Where the tests find the machine's settings. Its key is next to it, in test-machine,
# which test-machine.sh saves. AWS allows no parameter name that starts with aws.
resource "aws_ssm_parameter" "test_machine_settings" {
  name        = "/github-access/aws-dev-github-access/test-machine-settings"
  description = "What the tests' machine passes to clients/machine.py."
  type        = "String"
  value       = join("\n", [module.access.machines["test"], module.access.machines["tester"]])
}

output "functions" {
  value = module.access.functions
}

output "machines" {
  value = module.access.machines
}

output "not_ready" {
  value = module.access.not_ready
}
