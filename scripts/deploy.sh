#!/usr/bin/env bash
#
# Deploys production from GitHub `main`, never from this machine's working copy.
#
#   - postos-infra itself must be clean and exactly at origin/main.
#   - Every backend and frontend is cloned fresh from its repo's main branch into
#     .build/<name> and built there, so an uncommitted edit or a stray local
#     branch in ../postos-marketing-agent cannot reach production.
#
# Usage:
#   ./scripts/deploy.sh                        # everything
#   ./scripts/deploy.sh marketing-agent        # one backend: build + its stack only
#   ./scripts/deploy.sh landing dashboard      # frontends: npm ci + npm run deploy
#   ./scripts/deploy.sh shared                 # rate-limit table + budget alert
#   ./scripts/deploy.sh workers                # Cloudflare Workers only
#   ./scripts/deploy.sh marketing-agent -- -c alertEmail=you@example.com
#
# Arguments after `--` go to `cdk deploy`. The first ever deploy must be a full
# one: a service stack imports the rate-limit table from the shared stack.
set -euo pipefail

cd "$(dirname "$0")/.."
INFRA_DIR="$(pwd)"

die() { echo "ERROR: $*" >&2; exit 1; }

TARGETS=()
CDK_ARGS=()
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--" ]]; then shift; CDK_ARGS=("$@"); break; fi
  TARGETS+=("$1"); shift
done
[[ ${#TARGETS[@]} -eq 0 ]] && TARGETS=(all)

wants() {
  local t
  for t in "${TARGETS[@]}"; do [[ "$t" == "$1" || "$t" == all ]] && return 0; done
  return 1
}

# --- postos-infra must itself be what is on GitHub -------------------------------
git fetch --quiet origin main
[[ -z "$(git status --porcelain)" ]] ||
  die "postos-infra has uncommitted changes. Commit and push them, then deploy."
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] ||
  die "postos-infra is not at origin/main. Pull (or push) first."

# --- Resolve targets against the registry in lib/config.ts -----------------------
SERVICES=()   # kind<TAB>name<TAB>repo<TAB>stackId — backends first, then frontends
while IFS= read -r line; do
  [[ -n "${line}" ]] && SERVICES+=("${line}")
done < <(npx ts-node --prefer-ts-exts scripts/list-services.ts)

KNOWN="all shared workers"
for entry in ${SERVICES[@]+"${SERVICES[@]}"}; do
  IFS=$'\t' read -r _ name _ _ <<< "${entry}"
  KNOWN+=" ${name}"
done
for t in "${TARGETS[@]}"; do
  [[ " ${KNOWN} " == *" ${t} "* ]] || die "Unknown target '${t}'. Known: ${KNOWN}"
done

STACKS=()
wants shared && STACKS+=(PostosShared)

# Fresh clone of main into .build/<name>, left in $dir; prints the commit so you
# know what shipped. Sets a variable rather than echoing a path: `set -e` does not
# reach inside $(...) on macOS's bash 3.2, so a failed clone would go unnoticed.
clone_main() {
  dir="${INFRA_DIR}/.build/$1"
  echo "=== $1: cloning main from $2 ==="
  rm -rf "${dir}"
  git clone --quiet --depth 1 --branch main "$2" "${dir}"
  echo "  commit $(git -C "${dir}" log -1 --format='%h %s')"
}

# --- Build each selected backend ---------------------------------------------------
for entry in ${SERVICES[@]+"${SERVICES[@]}"}; do
  IFS=$'\t' read -r kind name repo stack <<< "${entry}"
  [[ "${kind}" == backend ]] && wants "${name}" || continue

  docker info >/dev/null 2>&1 || die "Docker is not running; the Lambda zip is built inside it."
  clone_main "${name}" "${repo}"
  (cd "${dir}" && npm run build:lambda)
  STACKS+=("${stack}")
done

# --- AWS ---------------------------------------------------------------------------
if [[ ${#STACKS[@]} -gt 0 ]]; then
  echo "=== Deploying AWS stacks: ${STACKS[*]} ==="
  if wants all; then
    npx cdk deploy --all --require-approval broadening ${CDK_ARGS[@]+"${CDK_ARGS[@]}"}
  else
    # --exclusively: deploy only these, not their dependencies (the shared stack).
    npx cdk deploy "${STACKS[@]}" --exclusively --require-approval broadening \
      ${CDK_ARGS[@]+"${CDK_ARGS[@]}"}
  fi
fi

# --- Cloudflare ------------------------------------------------------------------
if wants workers; then
  echo "=== Deploying Cloudflare Workers ==="
  shopt -s nullglob
  workers=("${INFRA_DIR}"/workers/*/wrangler.toml)
  if [[ ${#workers[@]} -eq 0 ]]; then
    echo "  No wrangler.toml under workers/ — see workers/README.md."
  fi
  for config in "${workers[@]}"; do
    worker_dir="$(dirname "${config}")"
    echo "  $(basename "${worker_dir}")..."
    (cd "${worker_dir}" && npx wrangler deploy)
  done
fi

# --- Frontends, after AWS so a new backend is live before the UI that calls it ------
for entry in ${SERVICES[@]+"${SERVICES[@]}"}; do
  IFS=$'\t' read -r kind name repo _ <<< "${entry}"
  [[ "${kind}" == frontend ]] && wants "${name}" || continue

  clone_main "${name}" "${repo}"
  (cd "${dir}" && npm ci && npm run deploy)
done

echo
echo "Deployed: ${TARGETS[*]}. Rollback = revert the bad commit on main, then deploy again."
