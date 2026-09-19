#!/usr/bin/env bash
#
# One command for the whole backend: build each service's zip, deploy the AWS
# stacks, then deploy the Cloudflare Workers.
#
# Order matters. CDK needs the zips to exist before synthesis, and the Workers are
# independent of AWS so they go last — a Worker failure should not leave AWS
# half-deployed.
#
# Usage:
#   ./scripts/deploy.sh              # everything
#   ./scripts/deploy.sh --aws-only
#   ./scripts/deploy.sh --skip-build
set -euo pipefail

cd "$(dirname "$0")/.."
INFRA_DIR="$(pwd)"

AWS_ONLY=false
SKIP_BUILD=false
for arg in "$@"; do
  case "${arg}" in
    --aws-only)   AWS_ONLY=true ;;
    --skip-build) SKIP_BUILD=true ;;
    *) echo "Unknown flag: ${arg}" >&2; exit 2 ;;
  esac
done

# Read the enabled services out of the registry rather than duplicating the list.
# A while-read loop rather than `mapfile`, which is bash 4+ and macOS ships 3.2.
SERVICE_PATHS=()
while IFS= read -r line; do
  [[ -n "${line}" ]] && SERVICE_PATHS+=("${line}")
done < <(npx ts-node scripts/list-services.ts)

if [[ ${#SERVICE_PATHS[@]} -eq 0 ]]; then
  echo "No enabled services in lib/config.ts — nothing to deploy." >&2
  exit 1
fi

if [[ "${SKIP_BUILD}" == false ]]; then
  echo "=== Building deployment packages ==="
  for entry in "${SERVICE_PATHS[@]}"; do
    name="${entry%%$'\t'*}"
    rel="${entry##*$'\t'}"
    dir="${INFRA_DIR}/${rel}"

    if [[ ! -d "${dir}" ]]; then
      echo "  ${name}: no package at ${dir}" >&2
      echo "  Clone it, or set enabled: false in lib/config.ts." >&2
      exit 1
    fi

    echo "  ${name}..."
    (cd "${dir}" && npm run build:lambda)
  done
  echo
fi

echo "=== Deploying AWS stacks ==="
npx cdk deploy --all --require-approval broadening
echo

if [[ "${AWS_ONLY}" == true ]]; then
  echo "Skipping Cloudflare (--aws-only)."
  exit 0
fi

echo "=== Deploying Cloudflare Workers ==="
shopt -s nullglob
workers=("${INFRA_DIR}"/workers/*/wrangler.toml)
if [[ ${#workers[@]} -eq 0 ]]; then
  echo "  No wrangler.toml under workers/ — see workers/README.md."
else
  for config in "${workers[@]}"; do
    worker_dir="$(dirname "${config}")"
    echo "  $(basename "${worker_dir}")..."
    (cd "${worker_dir}" && npx wrangler deploy)
  done
fi

cat <<'EOF'

Deployed. The API endpoint is the ApiUrl output above — set it as
NEXT_PUBLIC_API_URL in Vercel for the dashboard.

Not managed here (see README): R2 buckets, DNS records, and the Cloudflare
rate-limiting rule.
EOF
