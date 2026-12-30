// What each function may ask GitHub for. This is the whole list: a caller picks a
// function, and AWS decides which ones it may call. Nothing in a request can add
// a permission.

const settings = (level) => ({
  organization_administration: level,
  members: level,
  organization_custom_roles: level,
  administration: level,
  contents: level,
  environments: level,
  actions_variables: level,
  // GitHub shows a private repo's environments only to an app that can read Actions.
  actions: "read",
});

export const FUNCTIONS = {
  // Pull request plans and the nightly check. It can't change anything.
  read_settings: { gives: "token", permissions: settings("read") },
  // Terraform applies. The only one with admin.
  change_settings: { gives: "token", permissions: settings("write") },
};
