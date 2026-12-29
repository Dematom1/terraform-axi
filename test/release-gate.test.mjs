import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const { jobs } = load(readFileSync(".github/workflows/weekly-release.yml", "utf8"));
const gateStep = jobs.gate.steps.find((step) => step.id === "gate");

function gate(event, ref, day) {
  const dir = mkdtempSync(join(tmpdir(), "release-gate-"));
  const output = join(dir, "output");
  try {
    // Freeze the instant, leaving UTC conversion and formatting to BSD or GNU date.
    const epoch = Date.parse(day) / 1000;
    const at = process.platform === "darwin" ? `-r ${epoch}` : `-d @${epoch}`;
    const script = `date() { command date ${at} "$@"; }\n${gateStep.run}`;
    execFileSync("bash", ["--noprofile", "--norc", "-ec", script], {
      env: { TZ: "America/Los_Angeles", GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_OUTPUT: output },
    });
    // Actions compares outputs without regard to case, so only the exact line counts.
    const written = readFileSync(output, "utf8");
    expect(["run=true\n", "run=false\n"]).toContain(written);
    return written === "run=true\n";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The monthly release policy limits scheduled merges, not manual inspections.
it.each([
  ["schedule", "2026-06-01", true],
  ["schedule", "2026-12-07", true],
  ["schedule", "2026-06-08", false],
  ["schedule", "2026-12-21", false],
  ["schedule", "2026-12-01", false],
  ["workflow_dispatch", "2026-12-21", true],
])("release gate for %s on %s returns %s", (event, day, expected) => {
  expect(gate(event, "refs/heads/main", day)).toBe(expected);
});

it("hands the gate's answer to both merge jobs", () => {
  expect(jobs.gate.outputs).toEqual({ run: "${{ steps.gate.outputs.run }}" });
  expect(jobs.preview.needs).toBe("gate");
  expect(jobs.release.needs).toBe("gate");
});

// GitHub's job conditions: the operators weekly-release.yml uses, with its
// case-insensitive string comparison. Anything else throws.
function evaluate(source, context) {
  const tokens = source.match(/'[^']*'|==|!=|&&|\|\||[!()]|[\w.-]+|\S/g);
  let at = 0;
  const take = (token) => tokens[at] === token && ++at > 0;
  const same = (a, b) => (typeof a === "string" ? a.toLowerCase() === String(b).toLowerCase() : a === b);
  const primary = () => {
    if (take("!")) return !primary();
    if (take("(")) {
      const value = either();
      if (!take(")")) throw new Error(`Unbalanced: ${source}`);
      return value;
    }
    const token = tokens[at++];
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token === "toJSON" && take("(")) {
      const value = either();
      if (!take(")")) throw new Error(`Unbalanced: ${source}`);
      return JSON.stringify(value);
    }
    if (!(token in context)) throw new Error(`Unset context ${token} in: ${source}`);
    return context[token];
  };
  const compare = () => {
    const left = primary();
    if (take("==")) return same(left, primary());
    if (take("!=")) return !same(left, primary());
    return left;
  };
  const both = () => {
    let value = compare();
    while (take("&&")) {
      const right = compare();
      value = Boolean(value) && Boolean(right);
    }
    return value;
  };
  const either = () => {
    let value = both();
    while (take("||")) {
      const right = both();
      value = Boolean(value) || Boolean(right);
    }
    return value;
  };
  const result = Boolean(either());
  if (at !== tokens.length) throw new Error(`Unsupported expression: ${source}`);
  return result;
}

// A real merge, and so the release App key, is reachable only from main: by the
// first-Monday schedule or by a dispatch with dry run off. A dry run stays keyless.
it("routes every event, ref, day and dry-run value to the right job", () => {
  const cases = [];
  for (const ref of ["refs/heads/main", "refs/heads/Main", "refs/heads/fix", "refs/tags/v1.0.0"]) {
    for (const [day, firstMonday] of [
      ["2026-06-01", true],
      ["2026-06-08", false],
    ]) {
      cases.push({ event: "schedule", ref, day, firstMonday, dry: null });
      for (const dry of [true, false]) cases.push({ event: "workflow_dispatch", ref, day, firstMonday, dry });
    }
  }
  expect(cases).toHaveLength(24);
  for (const { event, ref, day, firstMonday, dry } of cases) {
    const context = {
      "needs.gate.outputs.run": String(gate(event, ref, day)),
      "github.ref": ref,
      "github.event_name": event,
      "inputs.dry-run": dry,
    };
    const main = ref === "refs/heads/main";
    expect(
      { preview: evaluate(jobs.preview.if, context), release: evaluate(jobs.release.if, context) },
      `${event} ${ref} ${day} dry-run=${dry}`,
    ).toEqual({
      preview: main && event === "workflow_dispatch" && dry === true,
      release: main && ((event === "schedule" && firstMonday) || dry === false),
    });
  }
});
