import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const { jobs } = load(readFileSync(".github/workflows/weekly-release.yml", "utf8"));

// The monthly release policy limits scheduled merges, not manual inspections.
it.each([
  ["schedule", "2026-06-01", true],
  ["schedule", "2026-12-07", true],
  ["schedule", "2026-06-08", false],
  ["schedule", "2026-12-21", false],
  ["schedule", "2026-12-01", false],
  ["workflow_dispatch", "2026-12-21", true],
])("release gate for %s on %s returns %s", (event, day, expected) => {
  const dir = mkdtempSync(join(tmpdir(), "release-gate-"));
  const output = join(dir, "output");
  try {
    // Freeze the instant, leaving UTC conversion and formatting to BSD or GNU date.
    const epoch = Date.parse(day) / 1000;
    const at = process.platform === "darwin" ? `-r ${epoch}` : `-d @${epoch}`;
    const step = jobs[jobs.release.needs].steps.find((step) => step.id === "gate");
    const script = `date() { command date ${at} "$@"; }\n${step.run}`;
    execFileSync("bash", ["--noprofile", "--norc", "-ec", script], {
      env: { TZ: "America/Los_Angeles", GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output },
    });
    expect(readFileSync(output, "utf8").trim()).toBe(`run=${expected}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
