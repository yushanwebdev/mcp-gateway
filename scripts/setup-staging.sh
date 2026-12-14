#!/usr/bin/env bash
# Run locally with an administrator's GitHub CLI session. Never run in CI.
set -euo pipefail
set +x
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
target="repos/$repo/environments/staging"

echo "Configuring GitHub Actions for $repo (staging, branch main only)."
read -r -p "Existing pair enrolled, bootstrap removed and Workers Free capacity checked? [yes/N] " answer
[[ "$answer" == yes ]] || exit 1

# Never replace an existing environment's protection rules.
environments=$(gh api --paginate "repos/$repo/environments" --jq '.environments[].name')
if ! grep -iqx staging <<<"$environments"; then
  gh api -X PUT "$target" -F 'deployment_branch_policy[protected_branches]=false' \
    -F 'deployment_branch_policy[custom_branch_policies]=true' --silent
fi
if [[ $(gh api "$target" --jq '.deployment_branch_policy.custom_branch_policies') != true ]]; then
  echo "Restrict the staging environment to selected branches (main only) before continuing." >&2
  exit 1
fi
rules=$(gh api --paginate "$target/deployment-branch-policies" --jq '.branch_policies[] | .type + ":" + .name')
if [[ -z "$rules" ]]; then
  gh api -X POST "$target/deployment-branch-policies" -f type=branch -f name=main --silent
elif [[ "$rules" != branch:main ]]; then
  echo "Unexpected staging branch or tag rules. Review them before enabling deployment." >&2
  exit 1
fi

# gh prompts without echo and encrypts locally. Keep existing secrets on reruns.
names=$(gh secret list --repo "$repo" --env staging --json name --jq '.[].name')
for key in STAGING_CLOUDFLARE_ACCOUNT_ID STAGING_CLOUDFLARE_API_TOKEN; do
  if ! grep -Fxq "$key" <<<"$names"; then
    gh secret set "$key" --repo "$repo" --env staging
  fi
done
gh variable set STAGING_FREE_CONFIRMED --repo "$repo" --body true
echo "Staging is enabled for the next verified push to main."
