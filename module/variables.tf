variable "github" {
  description = "The organization, and the app that is installed on it. app_id is on the app's settings page. Without it, everything is made ready and nothing works yet."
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
    condition     = can(regex("^[a-z][a-z0-9-]{1,38}[a-z0-9]$", var.name))
    error_message = "name must be 3 to 40 lowercase letters, digits and hyphens."
  }
}

variable "functions" {
  description = "The functions to have, and for each the IAM roles in this account that may call it, by name."
  type        = map(object({ callers = optional(list(string), []) }))
  default     = {}

  validation {
    condition     = alltrue([for f in keys(var.functions) : contains(["read_settings", "change_settings", "open_pull_request", "tag_release"], f)])
    error_message = "functions takes read_settings, change_settings, open_pull_request and tag_release."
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

variable "alarm_actions" {
  description = "ARNs told when the hourly check fails, such as an SNS topic."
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
