#!/usr/bin/env bash
#
# Creates the SecureString parameters the Lambdas read at boot.
#
# CloudFormation cannot create SecureString parameters, so this runs once by hand.
# That is a feature here: secret values never enter a CDK template, and a Lambda
# environment variable is stored in plaintext and readable by anyone who can
# describe the function.
#
# Usage:
#   ./scripts/create-secrets.sh marketing-agent
#
# Prompts for each value; input is not echoed.
set -euo pipefail

SERVICE="${1:-}"
if [[ -z "${SERVICE}" ]]; then
  echo "Usage: $0 <service-name>   e.g. $0 marketing-agent" >&2
  exit 2
fi

REGION="${AWS_REGION:-us-east-1}"

# Keep this list in step with secretParameters in lib/config.ts.
case "${SERVICE}" in
  marketing-agent)
    KEYS=(
      DATABASE_URL
      JWT_SECRET
      AI_API_KEY
      CLOUDFLARE_IMAGE_API_KEY
      R2_ACCESS_KEY
      R2_SECRET_KEY
    )
    ;;
  post-agent)
    KEYS=(DATABASE_URL JWT_SECRET)
    ;;
  *)
    echo "Unknown service '${SERVICE}'. Add it here and in lib/config.ts." >&2
    exit 2
    ;;
esac

echo "Writing SecureString parameters for ${SERVICE} in ${REGION}."
echo "Leave a value blank to skip that parameter."
echo

for key in "${KEYS[@]}"; do
  name="/postos/${SERVICE}/${key}"

  if aws ssm get-parameter --name "${name}" --region "${REGION}" >/dev/null 2>&1; then
    printf '  %s exists. Overwrite? [y/N] ' "${name}"
    read -r answer
    [[ "${answer}" == "y" || "${answer}" == "Y" ]] || { echo "    skipped"; continue; }
  fi

  printf '  %s = ' "${key}"
  read -rs value
  echo
  if [[ -z "${value}" ]]; then
    echo "    skipped"
    continue
  fi

  aws ssm put-parameter \
    --name "${name}" \
    --value "${value}" \
    --type SecureString \
    --overwrite \
    --region "${REGION}" \
    --output text --query Version >/dev/null

  echo "    written"
done

cat <<EOF

Done. Reminders:
  - JWT_SECRET must be 32+ random characters, or the app refuses to boot in
    production (env.validation.ts rejects known placeholders).
  - DATABASE_URL should be the *pooled* connection string.
  - Rotating a value needs no redeploy: the functions read these at cold start.
EOF
