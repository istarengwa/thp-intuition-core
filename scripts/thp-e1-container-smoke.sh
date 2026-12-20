#!/usr/bin/env bash
# Builds one local image and proves THP E1 in a fresh Docker project. No push or live data.
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
command -v docker >/dev/null || { echo 'Docker CLI is required' >&2; exit 1; }
command -v openssl >/dev/null || { echo 'OpenSSL is required' >&2; exit 1; }

# Do not inherit Docker contexts or an address pointing to a remote host.
docker=(env -u DOCKER_CONTEXT -u DOCKER_HOST docker --host unix:///var/run/docker.sock)
if ! "${docker[@]}" info --format '{{.ServerVersion}}' >/dev/null 2>&1; then
  echo 'No access to the local Docker socket; no builds or containers started.' >&2
  exit 1
fi

suffix="$(date -u +%Y%m%d%H%M%S)-$(openssl rand -hex 6)"
project="thp-e1-$suffix"
tmp="$(mktemp -d)"
network= pg= migrate= api=
cleanup() {
  set +e
  for container in "$api" "$migrate" "$pg"; do
    if [[ -n "$container" ]]; then "${docker[@]}" rm -f -v "$container" >/dev/null; fi
  done
  if [[ -n "$network" ]]; then "${docker[@]}" network rm "$network" >/dev/null; fi
  rm -f -- "$tmp/env" "$tmp/iid" "$tmp/context.tar"
  rmdir -- "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077

# Build only from committed source; never add local or untracked content.
git diff --quiet HEAD -- || {
  echo 'Commit tracked changes before building a release-candidate image.' >&2
  exit 1
}
git cat-file -e HEAD:services/api/scripts/thp-smoke.ts
git archive --format=tar --output="$tmp/context.tar" HEAD
"${docker[@]}" build --iidfile "$tmp/iid" --build-arg "VCS_REF=$(git rev-parse HEAD)" \
  -f docker/Dockerfile.api - <"$tmp/context.tar"
image="$(cat "$tmp/iid")"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Expected immutable local image ID' >&2; exit 1; }

# Like coolify/docker-compose.yml, use a real PG17 Timescale container and the same API image
# for its one-shot migration and the API. No profiles, workers, host ports or user mounts.
network="$("${docker[@]}" network create --internal "$project")"
db_image=timescale/timescaledb-ha:pg17
db_password="$(openssl rand -hex 24)"
printf 'POSTGRES_USER=intuition\nPOSTGRES_PASSWORD=%s\nPOSTGRES_DB=intuition_kg\n' "$db_password" >"$tmp/env"
pg="$("${docker[@]}" create --network "$network" --network-alias postgres-kg --env-file "$tmp/env" "$db_image")"
"${docker[@]}" start "$pg" >/dev/null
for attempt in {1..60}; do
  if "${docker[@]}" exec "$pg" pg_isready -h 127.0.0.1 -U intuition -d intuition_kg >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 60 ]]; then echo 'PostgreSQL fixture did not become ready' >&2; exit 1; fi
  sleep 1
done
printf 'DATABASE_KG_URL=postgresql://intuition:%s@postgres-kg:5432/intuition_kg\nAPI_AUTH=gated\nAPI_RATE_LIMIT_RPM=0\n' "$db_password" >"$tmp/env"
migrate="$("${docker[@]}" create --network "$network" --env-file "$tmp/env" -w /repo/packages/database-kg "$image" bun src/migrate.ts)"
"${docker[@]}" start -a "$migrate"
[[ "$("${docker[@]}" inspect -f '{{.State.ExitCode}}' "$migrate")" == 0 ]]
api="$("${docker[@]}" create --network "$network" --env-file "$tmp/env" "$image")"
[[ "$("${docker[@]}" inspect -f '{{.Image}}' "$migrate")" == "$image" ]]
[[ "$("${docker[@]}" inspect -f '{{.Image}}' "$api")" == "$image" ]]
"${docker[@]}" start "$api" >/dev/null
for attempt in {1..30}; do
  if "${docker[@]}" exec "$api" curl -fsS 'http://127.0.0.1:3000/health' >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 30 ]]; then echo 'API fixture did not become ready' >&2; exit 1; fi
  sleep 1
done
# Fixture write key never appears in console output, CLI arguments or a file.
account="0x$(openssl rand -hex 20)"
"${docker[@]}" exec "$api" bun scripts/keys.ts create --name thp-e1-disposable --account "$account" |
  sed -n 's/^  \(ik_[a-z0-9]*\)$/\1/p' |
  "${docker[@]}" exec -i -e THP_E1_ALLOW_WRITES=ephemeral-fixture "$api" bun scripts/thp-smoke.ts
printf 'Validated one local image ID for migration and API: %s\n' "$image"
printf 'For Coolify, publish this verified image privately and use its registry digest, not a local ID. Nothing was pushed.\n'
