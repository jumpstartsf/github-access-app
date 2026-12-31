variable "github" {
  description = "The organization, and the app that is installed on it. app_id is on the app's settings page. Without it, the module uses the app that the setup page made, and until then nothing works yet."
  type = object({
    org    = string
    app_id = optional(number)
  })

  validation {
    condition     = can(regex("^[A-Za-z0-9](-?[A-Za-z0-9])*$", var.github.org))
    error_message = "github.org must be the organization's login, such as acme."
  }
}

variable "name" {
  description = "The start of every resource's name."
  type        = string
  default     = "aws-mgmt-github-access"

  validation {
    # The longest name built from it, an IAM role's, may have 64 characters.
    condition     = can(regex("^[a-z][a-z0-9-]{1,35}[a-z0-9]$", var.name))
    error_message = "name must be 3 to 37 lowercase letters, digits and hyphens."
  }
}

variable "functions" {
  description = <<-EOT
    The functions to have, and for each who may call it:
      callers  IAM roles in this account, by name
      jobs     GitHub Actions jobs, by the subject they sign in to AWS with, such as
               repo:acme/web:environment:release. They share a role made for them,
               <name>-<function>-job-role, and need GitHub's OIDC provider in this account.
      partners One role each in another company's account, such as a service that keeps your
               repos up to date, with the external ID it uses for you. They share a role
               made for them, <name>-partner-role. Only four functions take them, and each
               you leave out is one they can't call: read_activity gives them a token that
               can only read, open_pull_request and move_waiting_jobs give none, and neither
               does merge_pull_request, which also needs open_pull_request.
      accounts IAM roles in your other AWS accounts, by ARN, such as a SIEM's in the log account.
               They share a role made for them, <name>-siem-role, and take it on to call. Only
               read_security and set_webhook take them.
      machines Machines outside AWS, by name, each with the certificate it printed when
               clients/machine.py made its key. They sign in with it (IAM Roles Anywhere).
               For add_runner each has a role of its own, <name>-<machine>-role. For the older
               manage_runners they share <name>-machine-role, and for request_access
               <name>-page-role. No other function takes them. A name is for one machine.
      releases For tag_release: for a repo with jobs, the other repos those jobs may release,
               such as { deploy = ["api"] }. Without it, only their own.
      labels   For add_runner: for each machine, the labels of the jobs it may run.
  EOT
  type = map(object({
    callers = optional(list(string), [])
    jobs    = optional(list(string), [])
    partners = optional(list(object({
      role_arn    = string
      external_id = string
    })), [])
    accounts = optional(list(string), [])
    machines = optional(map(string), {})
    labels   = optional(map(list(string)), {})
    releases = optional(map(list(string)), {})
  }))
  default = {}

  validation {
    condition     = alltrue([for f in keys(var.functions) : contains(["read_settings", "change_settings", "add_runner", "manage_runners", "read_activity", "read_security", "open_pull_request", "merge_pull_request", "move_waiting_jobs", "request_access", "tag_release", "set_webhook"], f)])
    error_message = "functions takes read_settings, change_settings, add_runner, manage_runners, read_activity, open_pull_request, read_security, merge_pull_request, move_waiting_jobs, request_access, tag_release and set_webhook."
  }

  validation {
    # An environment or a branch, by its exact name. Never a pull request.
    condition     = alltrue(flatten([for f in values(var.functions) : [for j in f.jobs : can(regex("^repo:[^:*?]+:(environment:|ref:refs/heads/)[^*?]+$", j))]]))
    error_message = "Each of a function's jobs must be repo:<owner>/<repo>:environment:<name> or repo:<owner>/<repo>:ref:refs/heads/<branch>, without wildcards."
  }

  validation {
    condition     = alltrue([for f, v in var.functions : contains(["read_activity", "open_pull_request", "merge_pull_request", "move_waiting_jobs"], f) || length(v.partners) == 0])
    error_message = "Only read_activity, open_pull_request, merge_pull_request and move_waiting_jobs take partners. The other functions give a token that can do more, or release."
  }

  validation {
    # They share one role.
    condition     = length(distinct([for v in values(var.functions) : jsonencode(v.partners) if length(v.partners) > 0])) <= 1
    error_message = "Functions that take partners must all have the same ones, or none."
  }

  validation {
    condition     = try(length(var.functions["merge_pull_request"].partners), 0) == 0 || try(length(var.functions["open_pull_request"].partners), 0) > 0
    error_message = "merge_pull_request merges only what open_pull_request opened, so its partners need that function too."
  }

  validation {
    # A whole account, or a wildcard, would let in more than the one role.
    condition = alltrue(flatten([for f in values(var.functions) : [for p in f.partners :
      can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$", p.role_arn)) && can(regex("^[A-Za-z0-9+=,.@:/-]{16,1000}$", p.external_id))
    ]]))
    error_message = "Each partner needs role_arn, the ARN of one IAM role, and an external_id of 16 or more letters, digits and +=,.@:/-."
  }

  validation {
    condition     = alltrue([for f, v in var.functions : contains(["read_security", "set_webhook"], f) || length(v.accounts) == 0])
    error_message = "Only read_security and set_webhook take accounts."
  }

  validation {
    # They share one role.
    condition     = length(distinct([for v in values(var.functions) : jsonencode(v.accounts) if length(v.accounts) > 0])) <= 1
    error_message = "read_security and set_webhook must have the same accounts, or none."
  }

  validation {
    condition     = alltrue(flatten([for f in values(var.functions) : [for a in f.accounts : can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$", a))]]))
    error_message = "Each of a function's accounts must be the ARN of one IAM role."
  }

  validation {
    condition     = alltrue([for f, v in var.functions : contains(["add_runner", "manage_runners", "request_access"], f) || length(v.machines) == 0])
    error_message = "Only add_runner, manage_runners and request_access take machines."
  }

  validation {
    condition     = alltrue([for f, v in var.functions : f == "add_runner" ? length(v.callers) + length(v.jobs) == 0 && toset(keys(v.labels)) == toset(keys(v.machines)) : length(v.labels) == 0])
    error_message = "add_runner takes machines, and labels for each of them. Only it takes labels, and nothing else may call it."
  }

  validation {
    condition     = alltrue([for f, v in var.functions : length(v.releases) == 0 || f == "tag_release" && length(setsubtract(keys(v.releases), [for j in v.jobs : try(regex("^repo:[^/]+/([^:@]+)", j)[0], "")])) == 0])
    error_message = "Only tag_release takes releases, for repos that its jobs run in."
  }

  validation {
    # A machine with one of GitHub's own labels would be offered every repo's jobs.
    condition = alltrue(flatten([for v in values(var.functions) : [for labels in values(v.labels) : length(labels) > 0 && alltrue([for l in labels :
      can(regex("^[a-z][a-z0-9-]{1,39}$", l)) && !can(regex("^((ubuntu|windows|macos)-.*|self-hosted|linux|windows|macos|x64|arm|arm64)$", l))
    ])]]))
    error_message = "Each machine needs labels of 2 to 40 lowercase letters, digits and dashes, and none that GitHub's own runners have."
  }

  validation {
    condition     = length(setintersection(try(keys(var.functions["add_runner"].machines), []), concat([for f in keys(var.functions) : replace(f, "_", "-")], ["machine", "page", "partner", "siem", "setup"]))) == 0
    error_message = "A machine can't have the name of a function, or be called machine, page, partner, siem or setup: those are roles of the module's own."
  }

  validation {
    condition     = length(distinct(flatten([for v in values(var.functions) : keys(v.machines)]))) == length(flatten([for v in values(var.functions) : keys(v.machines)]))
    error_message = "Each machine calls one function, so its name is in one place only."
  }

  validation {
    condition     = alltrue(flatten([for f in values(var.functions) : [for name, c in f.machines : can(regex("^[a-z][a-z0-9-]{0,19}$", name)) && length(c) >= 200 && length(c) <= 4000 && can(regex("^MII[A-Za-z0-9+/]+={0,2}$", c))]]))
    error_message = "Each machine needs a name of up to 20 lowercase letters, digits and dashes, and the one line that clients/machine.py printed for it."
  }
}

variable "only_repositories" {
  description = "Keeps every token to these repos. Empty means all the app is installed on. Organization permissions can't be kept to a repo."
  type        = list(string)
  default     = []
}

variable "keys" {
  description = "KMS keys for the app's private key, oldest first. To replace the app's key, add a name, load the new key, then remove the old name."
  type        = list(string)
  default     = ["1"]

  validation {
    condition     = length(var.keys) > 0 && length(distinct(var.keys)) == length(var.keys) && alltrue([for k in var.keys : can(regex("^[a-z0-9]{1,8}$", k))])
    error_message = "keys needs one or more different names, of 1 to 8 lowercase letters and digits."
  }
}

variable "deployers" {
  description = <<-EOT
    Names of the IAM roles that deploy this, such as the one your Terraform applies with. When anyone
    else changes the functions, the key or their roles, an alarm goes off. Needs a CloudTrail trail
    of all regions in the account, and rules in us-east-1, where AWS reports changes to roles. Empty turns it off.
  EOT
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for r in var.deployers : can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", r))])
    error_message = "deployers takes names of IAM roles, without their path or ARN."
  }
}

variable "alarm_actions" {
  description = "ARNs told when an alarm goes off, such as an SNS topic."
  type        = list(string)
  default     = []
}

variable "permissions_boundary" {
  description = "ARN of a policy that limits the functions' roles, where an account asks for one."
  type        = string
  default     = null
}

variable "log_days" {
  description = "Days to keep the record of each token given."
  type        = number
  default     = 365
}

variable "tags" {
  description = "Tags for every resource."
  type        = map(string)
  default     = {}
}

variable "setup_page" {
  description = <<-EOT
    Adds a page that creates the GitHub app and loads its key, for an owner of the organization
    to open once: the setup_url output. The page is public, and only there while github.app_id
    is unset and it hasn't made an app yet. The next apply removes it. Set this to false to make
    the app by hand, without a public page.
  EOT
  type        = bool
  default     = true
}
