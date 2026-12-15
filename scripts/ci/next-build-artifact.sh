#!/usr/bin/env bash
set -euo pipefail

select_artifact() {
  export DISPATCH_REF="$1"
  local candidates artifact
  candidates=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$GITHUB_SHA&per_page=100" --jq '
    [.workflow_runs[]
      | select(.path == ".github/workflows/ci.yml"
               and (.repository.id | tostring) == env.GITHUB_REPOSITORY_ID
               and (.head_repository.id | tostring) == env.GITHUB_REPOSITORY_ID
               and .head_sha == env.GITHUB_SHA
               and ((.event == "push" and .head_branch == "main")
                    or (env.DISPATCH_REF != "" and .event == "workflow_dispatch"
                        and .head_branch == env.DISPATCH_REF)))]
    | sort_by(.run_started_at) | reverse | .[0:5][] | [.id, .head_branch] | @tsv
  ')
  local run_id source_branch
  while IFS=$'\t' read -r run_id source_branch; do
    [[ "$run_id" =~ ^[1-9][0-9]*$ ]] || continue
    export CANDIDATE_RUN="$run_id" CANDIDATE_REF="$source_branch"
    if ! artifact=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/artifacts?name=next-build&per_page=100" --jq '
      [.artifacts[]
        | select(.name == "next-build" and .expired == false
                 and ((.digest // "") | test("^sha256:[0-9a-f]{64}$"))
                 and (.workflow_run.id | tostring) == env.CANDIDATE_RUN
                 and (.workflow_run.repository_id | tostring) == env.GITHUB_REPOSITORY_ID
                 and (.workflow_run.head_repository_id | tostring) == env.GITHUB_REPOSITORY_ID
                 and .workflow_run.head_branch == env.CANDIDATE_REF
                 and .workflow_run.head_sha == env.GITHUB_SHA)]
      | if length == 1 then .[0].id else empty end
    '); then
      continue
    fi
    [[ "$artifact" =~ ^[1-9][0-9]*$ ]] || continue
    printf 'run_id=%s\nartifact_id=%s\n' "$run_id" "$artifact" >> "$GITHUB_OUTPUT"
    return 0
  done <<< "$candidates"

  echo "No eligible CI artifact; building the standalone tree from checkout."
  return 1
}

restore_artifact() (
  local archive="$1"
  [[ -f "$archive" && ! -L "$archive" ]]
  [[ ! -L .build && ! -e .build/next && ! -L .build/next ]]
  local staging
  staging=$(mktemp -d "${RUNNER_TEMP:?}/next-build-extract.XXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  tar -xzf "$archive" -C "$staging" --no-same-owner --no-same-permissions -- .build/next
  [[ ! -L "$staging/.build" && ! -L "$staging/.build/next" ]]
  node --input-type=module - "$staging/.build/next" <<'NODE'
import { mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const root = realpathSync(process.argv[2]);
const standalone = join(root, "standalone");
const destination = resolve(".build/next");
const dependencies = resolve("node_modules");
const within = (parent, entry) => entry === parent || entry.startsWith(parent + sep);

function inspect(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) {
      inspect(file);
    } else if (entry.isSymbolicLink()) {
      const link = readlinkSync(file);
      if (isAbsolute(link)) throw new Error("Build archive contains an absolute symlink.");
      const target = resolve(dirname(file), link);
      if (within(standalone, file) || within(root, target)) {
        const boundary = within(standalone, file) ? standalone : root;
        if (!within(boundary, realpathSync(file))) {
          throw new Error("Build archive symlink leaves its permitted tree.");
        }
      } else {
        // Turbopack links outside standalone can refer to installed checkout dependencies.
        const installedTarget = resolve(dirname(join(destination, relative(root, file))), link);
        if (!within(join(root, "node_modules"), file) || !within(dependencies, installedTarget)) {
          throw new Error("Build archive symlink leaves its permitted tree.");
        }
      }
    } else if (!entry.isFile()) {
      throw new Error("Build archive contains an unsupported file type.");
    }
  }
}

inspect(root);
const server = realpathSync(join(standalone, "server.js"));
if (!within(standalone, server) || !statSync(server).isFile()) {
  throw new Error("Build archive does not contain a valid standalone server.");
}
mkdirSync(dirname(destination), { recursive: true });
// A cross-device rename fails instead of leaving a partial Next.js build in checkout.
renameSync(root, destination);
NODE
  printf 'reused=true\n' >> "$GITHUB_OUTPUT"
)

case "${1:-}" in
  select) select_artifact "${2:-}" ;;
  restore) restore_artifact "$2" ;;
  *) exit 2 ;;
esac
