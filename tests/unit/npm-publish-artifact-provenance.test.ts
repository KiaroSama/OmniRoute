import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const helper = path.join(root, "scripts/ci/next-build-artifact.sh");
const repo = "example/OmniRoute";
const sha = "a".repeat(40);
const workflowPath = ".github/workflows/ci.yml";
const trustedRun = {
  id: 21,
  path: workflowPath,
  event: "push",
  head_branch: "main",
  repository: { id: 123 },
  head_repository: { id: 123 },
  head_sha: sha,
  run_started_at: "2026-01-02T00:00:00Z",
  conclusion: "failure",
};
const trustedArtifact = {
  id: 517,
  name: "next-build",
  expired: false,
  digest: `sha256:${"f".repeat(64)}`,
  workflow_run: {
    id: 21,
    repository_id: 123,
    head_repository_id: 123,
    head_branch: "main",
    head_sha: sha,
  },
};

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omni-next-build-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function select(dir: string, runs: object[], artifacts: object[], dispatchRef = "") {
  fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify({ workflow_runs: runs }));
  fs.writeFileSync(path.join(dir, "artifacts.json"), JSON.stringify({ artifacts }));
  fs.writeFileSync(path.join(dir, "output"), "");
  fs.writeFileSync(
    path.join(dir, "gh"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      '[[ "$1" == api && "$3" == --jq ]]',
      'case "$2" in',
      '  "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$GITHUB_SHA&per_page=100") json=runs ;;',
      '  "repos/$GITHUB_REPOSITORY/actions/runs/21/artifacts?name=next-build&per_page=100") json=artifacts ;;',
      "  *) exit 2 ;;",
      "esac",
      'jq -r "$4" "$FIXTURES/$json.json"',
    ].join("\n"),
    { mode: 0o700 }
  );
  const result = spawnSync("bash", [helper, "select", dispatchRef], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      FIXTURES: dir,
      GITHUB_REPOSITORY: repo,
      GITHUB_REPOSITORY_ID: "123",
      GITHUB_SHA: sha,
      GITHUB_OUTPUT: path.join(dir, "output"),
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return { status: result.status, output: fs.readFileSync(path.join(dir, "output"), "utf8") };
}

test(
  "publish reuse accepts the canonical CI build even when an unrelated job failed",
  { skip: process.platform === "win32" },
  (t) => {
    assert.deepEqual(select(fixture(t), [trustedRun], [trustedArtifact]), {
      status: 0,
      output: "run_id=21\nartifact_id=517\n",
    });
  }
);

test(
  "publish reuse rejects different workflows, events, refs, repositories and commits",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = fixture(t);
    for (const change of [
      { path: ".github/workflows/other.yml" },
      { event: "pull_request" },
      { event: "workflow_dispatch" },
      { head_branch: "release/preview" },
      { head_repository: { id: 456 } },
      { repository: { id: 456 } },
      { head_sha: "b".repeat(40) },
    ]) {
      assert.deepEqual(select(dir, [{ ...trustedRun, ...change }], [trustedArtifact]), {
        status: 1,
        output: "",
      });
    }
  }
);

test(
  "npm dry-run reuse requires dispatch on the exact build ref",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = fixture(t);
    const ref = "chore/preview";
    const run = { ...trustedRun, event: "workflow_dispatch", head_branch: ref };
    const artifact = {
      ...trustedArtifact,
      workflow_run: { ...trustedArtifact.workflow_run, head_branch: ref },
    };
    assert.equal(select(dir, [run], [artifact], ref).status, 0);
    assert.equal(select(dir, [run], [artifact], "chore/other").status, 1);
  }
);

test(
  "reuse fails closed for ambiguous or mismatched artifact metadata",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = fixture(t);
    for (const artifacts of [
      [{ ...trustedArtifact, expired: true }],
      [{ ...trustedArtifact, digest: null }],
      [{ ...trustedArtifact, workflow_run: { ...trustedArtifact.workflow_run, id: 22 } }],
      [
        {
          ...trustedArtifact,
          workflow_run: { ...trustedArtifact.workflow_run, head_repository_id: 456 },
        },
      ],
      [
        {
          ...trustedArtifact,
          workflow_run: { ...trustedArtifact.workflow_run, head_branch: "chore/other" },
        },
      ],
      [
        {
          ...trustedArtifact,
          workflow_run: { ...trustedArtifact.workflow_run, head_sha: "b".repeat(40) },
        },
      ],
      [trustedArtifact, { ...trustedArtifact, id: 518 }],
    ]) {
      assert.deepEqual(select(dir, [trustedRun], artifacts), { status: 1, output: "" });
    }
  }
);

test(
  "only a complete expected build tree moves into checkout",
  { skip: process.platform !== "linux" },
  (t) => {
    const dir = fixture(t);
    const source = path.join(dir, "source");
    const checkout = path.join(dir, "checkout");
    const archive = path.join(dir, "e2e-build.tar.gz");
    const standalone = path.join(source, ".build/next/standalone");
    fs.mkdirSync(standalone, { recursive: true });
    fs.mkdirSync(checkout);
    fs.writeFileSync(path.join(checkout, "package.json"), "{}");
    const restore = () =>
      spawnSync("bash", [helper, "restore", archive], {
        cwd: checkout,
        env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: path.join(dir, "output") },
        encoding: "utf8",
        timeout: 10_000,
      });
    const pack = () => execFileSync("tar", ["-czf", archive, "-C", source, ".build/next"]);
    fs.writeFileSync(archive, "");
    assert.notEqual(restore().status, 0);
    assert.equal(fs.existsSync(path.join(checkout, ".build")), false);
    pack();
    assert.equal(restore().status, 1);
    assert.equal(fs.existsSync(path.join(checkout, ".build")), false);
    fs.writeFileSync(path.join(standalone, "server.js"), "// Build fixture\n");
    const insideLink = path.join(standalone, "helper.js");
    fs.symlinkSync("missing.js", insideLink);
    pack();
    assert.equal(restore().status, 1);
    assert.equal(fs.existsSync(path.join(checkout, ".build")), false);
    fs.unlinkSync(insideLink);
    fs.symlinkSync("server.js", insideLink);
    const archiveDeps = path.join(source, ".build/next/node_modules");
    fs.mkdirSync(archiveDeps);
    fs.symlinkSync("../../../node_modules/fixture", path.join(archiveDeps, "fixture"));
    fs.mkdirSync(path.join(checkout, "node_modules/fixture"), { recursive: true });
    pack();
    assert.equal(restore().status, 0);
    assert.equal(
      fs.readFileSync(path.join(checkout, ".build/next/standalone/server.js"), "utf8"),
      "// Build fixture\n"
    );
    assert.equal(
      fs.readlinkSync(path.join(checkout, ".build/next/standalone/helper.js")),
      "server.js"
    );
    assert.equal(
      fs.realpathSync(path.join(checkout, ".build/next/node_modules/fixture")),
      fs.realpathSync(path.join(checkout, "node_modules/fixture"))
    );
    assert.equal(fs.readFileSync(path.join(checkout, "package.json"), "utf8"), "{}");
  }
);

test("only the npm dry-run ref may opt into dispatch reuse; consumers pin the artifact and check its digest", () => {
  for (const [file, job] of [
    ["npm-publish.yml", "publish"],
    ["electron-release.yml", "web-build"],
  ]) {
    const source = fs.readFileSync(path.join(root, ".github/workflows", file), "utf8");
    const { jobs } = load(source) as {
      jobs: Record<
        string,
        {
          steps: Array<{
            id?: string;
            name?: string;
            run: string;
            if: string;
            env: Record<string, string>;
            with: Record<string, string>;
          }>;
        }
      >;
    };
    const steps = jobs[job].steps;
    const select = steps.find((step) => step.id === "next-build-source");
    const download = steps.find((step) => step.id === "next-build-download");
    const restore = steps.find((step) => step.id === "reuse");
    const fallback = steps.find(
      (step) => step.name === "Require a clean Next.js build destination"
    );
    assert.ok(select && download && restore && fallback);
    assert.ok(
      steps.indexOf(select) < steps.indexOf(download) &&
        steps.indexOf(download) < steps.indexOf(restore)
    );
    assert.match(select.run, /next-build-artifact\.sh select/);
    if (file === "npm-publish.yml") {
      assert.match(
        select.env.DISPATCH_REF,
        /inputs\.dry_run == true && github\.ref_type == 'branch' && github\.ref_name/
      );
    } else {
      assert.equal(select.env.DISPATCH_REF, undefined);
    }
    assert.equal(
      download.with["artifact-ids"],
      "${{ steps.next-build-source.outputs.artifact_id }}"
    );
    assert.equal(download.with["run-id"], "${{ steps.next-build-source.outputs.run_id }}");
    assert.equal(download.with["digest-mismatch"], "error");
    assert.equal(download.with.path, "${{ runner.temp }}/next-build-download");
    assert.match(restore.if, /steps\.next-build-download\.outcome == 'success'/);
    assert.match(restore.run, /next-build-artifact\.sh restore/);
    assert.ok(steps.indexOf(restore) < steps.indexOf(fallback));
    assert.match(fallback.if, /steps\.reuse\.outputs\.reused != 'true'/);
    assert.match(fallback.run, /test ! -e \.build\/next/);
  }
});
