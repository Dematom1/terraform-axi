import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const directory = ".github/workflows";
const workflows = Object.fromEntries(
  readdirSync(directory)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => [name, load(readFileSync(join(directory, name), "utf8"))]),
);
const weekly = workflows["weekly-release.yml"].jobs;
const releasePlease = workflows["release-please.yml"].jobs["release-please"];
const isMint = (step) => /^actions\/create-github-app-token@/.test(step.uses ?? "");
// The reviewed argocd-axi merge action, approved for sibling callers by this commit.
const mergeAction = "Dematom1/argocd-axi/.github/actions/merge-release@0f44195afc659da991ef069c745cb8b5ad9dc4fa";

// The release key rule: the private key is read only by the App-token step of a
// job bound to the main-only Environment, in a workflow no pull request starts.
it("reads the release key only in protected token steps", () => {
  const protectedJobs = [];
  for (const [file, workflow] of Object.entries(workflows)) {
    const text = JSON.stringify(workflow);
    expect(text, `${file}: secrets are read by name`).not.toMatch(/toJSON\(\s*secrets|secrets\s*(\[|\.\*)/i);
    let allowed = 0;
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(typeof job.secrets, `${file}/${name}: no inherited secrets`).not.toBe("string");
      if (job.environment !== "trusted-main-automation") continue;
      for (const step of job.steps) {
        if (!isMint(step) || step.with["private-key"] !== "${{ secrets.RELEASE_APP_PRIVATE_KEY }}") continue;
        allowed++;
        protectedJobs.push(`${file}/${name}`);
        expect(step.uses, `${file}/${name}`).toMatch(/@[0-9a-f]{40}$/);
      }
    }
    // Actions matches secret names without regard to case.
    expect(text.match(/RELEASE_APP_PRIVATE_KEY/gi)?.length ?? 0, `${file}: key outside a protected step`).toBe(allowed);
    if (allowed > 0) {
      for (const event of Object.keys(workflow.on)) expect(["push", "schedule", "workflow_dispatch"]).toContain(event);
    }
  }
  expect(protectedJobs.sort()).toEqual(["release-please.yml/release-please", "weekly-release.yml/release"]);
  expect(workflows["release-please.yml"].on.push.branches).toEqual(["main"]);
});

it.each([
  ["release creation", releasePlease, "${{ github.event.repository.name }}"],
  ["real merge", weekly.release, "${{ steps.repository.outputs.name }}"],
])("%s mints a narrow token that a named step consumes", (_, job, repositories) => {
  const mint = job.steps.findIndex(isMint);
  const step = job.steps[mint];
  expect(step.name).toBeTruthy();
  expect(step.with).toEqual({
    "app-id": "${{ secrets.RELEASE_APP_ID }}",
    "private-key": "${{ secrets.RELEASE_APP_PRIVATE_KEY }}",
    owner: "${{ github.repository_owner }}",
    repositories,
    "permission-contents": "write",
    "permission-pull-requests": "write",
  });
  const token = `\${{ steps.${step.id}.outputs.token }}`;
  const user = job.steps.slice(mint + 1).find((next) => Object.values(next.with ?? {}).includes(token));
  expect(user?.name).toBeTruthy();
  for (const part of [job, step, user]) expect(part["continue-on-error"]).toBeUndefined();
});

// An owner with an empty repository list would cover the whole installation.
it("names this repository before the merge token is minted", () => {
  const steps = weekly.release.steps;
  const index = steps.findIndex((step) => step.id === "repository");
  expect(index).toBeGreaterThanOrEqual(0);
  expect(index).toBeLessThan(steps.findIndex(isMint));
  const dir = mkdtempSync(join(tmpdir(), "release-key-"));
  const output = join(dir, "output");
  try {
    execFileSync("bash", ["--noprofile", "--norc", "-ec", steps[index].run], {
      env: { GITHUB_REPOSITORY: "Dematom1/terraform-axi", GITHUB_OUTPUT: output },
    });
    expect(readFileSync(output, "utf8")).toBe("name=terraform-axi\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("runs the reviewed merge action, keyless in a dry run and serialized", () => {
  const merge = (job) => job.steps.find((step) => step.uses?.includes("/merge-release@"));
  expect(merge(weekly.preview)).toMatchObject({
    uses: mergeAction,
    with: { "dry-run": "true", "release-author": "${{ vars.RELEASE_APP_BOT_LOGIN }}" },
  });
  expect(Object.keys(merge(weekly.preview).with)).toHaveLength(2);
  expect(merge(weekly.release)).toMatchObject({
    uses: mergeAction,
    with: {
      "dry-run": "false",
      "release-author": "${{ steps.app-token.outputs.app-slug }}[bot]",
      "release-token": "${{ steps.app-token.outputs.token }}",
    },
  });
  expect(weekly.preview.environment).toBeUndefined();
  for (const job of [weekly.preview, weekly.release]) {
    expect(job.concurrency).toEqual({ group: "merge-release-${{ github.repository }}", "cancel-in-progress": false });
  }
});
