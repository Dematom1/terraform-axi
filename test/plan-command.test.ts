import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLAN_ARGS } from "../src/plan/command.js";
import { parsePlanFile } from "../src/plan/show.js";
import { writeFakeTerraform } from "./helpers.js";

const root = join(import.meta.dirname, "..");
const cli = join(root, "dist", "bin", "terraform-axi.js");
const planFixture = (name: string) => join(import.meta.dirname, "fixtures", "plan", name);

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tfaxi-plan-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Runs the built CLI with a scrubbed environment: no inherited cloud credentials. */
function tfaxi(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { PATH: `${home}:${process.env.PATH ?? ""}`, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ...env },
  });
  return { status: result.status, stdout: result.stdout, report: decode(result.stdout) as Record<string, unknown> };
}
/** Configures a wrapper that replays a captured plan stream instead of running Terraform. */
function withFakeWrapper(): string {
  writeFakeTerraform(join(home, "fake-terraform"));
  mkdirSync(join(home, ".config", "terraform-axi"), { recursive: true });
  writeFileSync(
    join(home, ".config", "terraform-axi", "config.json"),
    JSON.stringify({ binary: "auto", modules: [], wrapper: "env fake-terraform {module}" }),
  );
  return join(home, "calls.jsonl");
}
const calls = (log: string) =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { argv: string[]; env: Record<string, string> });
const changeRows = (report: Record<string, unknown>) =>
  Object.fromEntries(
    (report.changes as { address: string; action: string; flags: string; reason: string }[]).map((row) => [
      row.address,
      [row.action, row.flags, row.reason].filter(Boolean).join(" | "),
    ]),
  );

describe.each([
  ["terraform", "1.15.8"],
  ["tofu", "1.13.1"],
])("captured %s %s show -json document", (_flavor, version) => {
  it("decodes every action with the stream's reason words and Terraform's counts", () => {
    const events = parsePlanFile(readFileSync(planFixture(`${_flavor}-${version}-show.json`), "utf8"));
    expect(Object.fromEntries(events.changes.map((row) => [row.address, [row.action, row.reason ?? ""]]))).toEqual({
      "data.terraform_remote_state.deferred": ["read", "read_because_dependency_pending"],
      "terraform_data.forgotten": ["forget", "delete_because_no_resource_config"],
      "terraform_data.gone": ["DESTROY", "delete_because_no_resource_config"],
      "terraform_data.imported": ["import", ""],
      "terraform_data.keep": ["update", ""],
      "terraform_data.moved": ["move", ""],
      "terraform_data.new": ["create", ""],
      "terraform_data.repl": ["REPLACE", "cannot_update"],
    });
    // The same module planned live printed "Plan: 1 to import, 2 to add, 1 to change, 2 to destroy."
    expect(events.summary).toEqual({ add: 2, change: 1, destroy: 2, import: 1, forget: 1 });
    expect(events.outputs).toEqual([{ name: "token", action: "update", sensitive: true }]);
  });

  it("passes and fails --expect from the CLI without printing sensitive values", () => {
    const file = planFixture(`${_flavor}-${version}-show.json`);
    const pass = tfaxi(["plan", "--plan-json", file, "--expect", "add=2,change=1,destroy=2"]);
    expect(pass.status).toBe(0);
    expect(pass.report.expect).toEqual({ status: "pass" });
    const fail = tfaxi(["plan", "--plan-json", file, "--expect", "destroy=0"]);
    expect(fail.status).toBe(1);
    expect(fail.report.expect).toEqual({
      status: "fail",
      reasons: [
        "destroy: expected 0, planned 2 (terraform_data.gone DESTROY delete_because_no_resource_config, terraform_data.repl REPLACE cannot_update)",
      ],
    });
    for (const output of [pass.stdout, fail.stdout]) expect(output).not.toContain("SENTINEL");
  });
});

describe("show -json action completeness", () => {
  it("does not trust dropped or unknown resource and output actions", () => {
    const dropped = parsePlanFile(
      JSON.stringify({
        planned_values: {},
        resource_changes: [{ address: "x", change: { actions: ["no-op"] } }],
        resource_drift: [{ address: "y", type: "x", change: { actions: ["future-action"] } }],
        output_changes: { token: { actions: ["future-action"] } },
      }),
    );
    expect(dropped.changes).toEqual([]);
    expect(dropped.malformed).toBe(1);
    expect(dropped.summary).toBe("unavailable");

    const unknownResource = parsePlanFile(
      JSON.stringify({
        planned_values: {},
        resource_changes: [{ address: "x", change: { actions: ["future-action"] } }],
      }),
    );
    expect(unknownResource.changes[0]?.action).toBe("unknown");
    expect(unknownResource.malformed).toBe(1);
    expect(unknownResource.summary).toBe("unavailable");
  });
});

describe("plan --plan-json risk flags", () => {
  it("flags destroys, replacements, IAM, secrets, sensitive outputs, and unknown actions", () => {
    const { status, report, stdout } = tfaxi(["plan", "--plan-json", planFixture("risk-flags-show.json"), "--full"]);
    expect(changeRows(report)).toEqual({
      "aws_s3_bucket.logs": "DESTROY | destroy | delete_because_no_resource_config",
      "aws_instance.web": "REPLACE | destroy replace(tainted) | tainted",
      "aws_iam_role.deploy": "create | iam",
      "aws_iam_policy.ro": "DESTROY | destroy iam",
      "aws_secretsmanager_secret_version.db": "update | secret",
      "future_thing.x": "unknown | unknown | unrecognized action",
      "output.db_password": "create | secret",
      "data.aws_iam_policy_document.ro": "read",
    });
    expect(report.risk).toEqual({ high: 7, low: 1 });
    expect(report.drift).toEqual([{ address: "aws_s3_bucket.logs", action: "update", type: "aws_s3_bucket" }]);
    // An action that cannot be counted makes the counts unavailable, never a guess, and fails the command.
    expect(report.summary).toBe("unavailable");
    expect(report.status).toBe("incomplete");
    expect(status).toBe(1);
    expect(stdout).not.toContain("SENTINEL");
  });

  it.each([
    [
      "a state document",
      JSON.stringify({ format_version: "1.0", values: { root_module: {} } }),
      "not a Terraform plan",
    ],
    ["a non-plan JSON value", "[1,2]", "not a Terraform plan"],
  ])("rejects %s", (_name, contents, message) => {
    const file = join(home, "input.json");
    writeFileSync(file, contents);
    const { status, report } = tfaxi(["plan", "--plan-json", file]);
    expect(status).toBe(1);
    expect(String(report.error)).toContain(message);
  });

  it("counts malformed show entries and refuses to trust their counts", () => {
    const { status, report } = tfaxi(["plan", "--plan-json", planFixture("malformed-show.json"), "--expect", "add=0"]);
    expect(status).toBe(1);
    expect(report).toMatchObject({ status: "incomplete", malformed_lines: 3, summary: "unavailable" });
    expect(report.expect).toMatchObject({ status: "fail" });
  });

  it("treats an errored plan document as incomplete", () => {
    const file = join(home, "errored.json");
    writeFileSync(file, JSON.stringify({ format_version: "1.2", planned_values: {}, errored: true }));
    const { status, report } = tfaxi(["plan", "--plan-json", file, "--expect", "add=0"]);
    expect(status).toBe(1);
    expect(report.summary).toBe("unavailable");
    expect(report.expect).toEqual({
      status: "fail",
      reasons: ["planned counts unavailable: the plan has no complete change summary"],
    });
  });

  it("caps low-risk rows unless --full is given", () => {
    const lines = Array.from({ length: 30 }, (_, i) =>
      JSON.stringify({
        type: "planned_change",
        change: { resource: { addr: `terraform_data.n${i}`, resource_type: "terraform_data" }, action: "create" },
      }),
    );
    lines.push(JSON.stringify({ type: "change_summary", changes: { add: 30, change: 0, remove: 0 } }));
    const file = join(home, "many.jsonl");
    writeFileSync(file, lines.join("\n"));
    const capped = tfaxi(["plan", "--plan-json", file]);
    expect(capped.status).toBe(0);
    expect(capped.report.changes).toHaveLength(25);
    expect(capped.report.low_risk_omitted).toBe(5);
    const all = tfaxi(["plan", "--full", "--plan-json", file]);
    expect(all.report.changes).toHaveLength(30);
    expect(all.report.low_risk_omitted).toBeUndefined();
  });
});

describe("secret-safe plan and drift output", () => {
  it("withholds provider-only diagnostic values from offline plan review", () => {
    const result = tfaxi([
      "plan",
      "--plan-json",
      planFixture("provider-sensitive-warning.jsonl"),
      "--expect",
      "destroy=0",
      "--full",
    ]);
    expect(result.stdout.includes("synthetic-provider-sensitive-value")).toBe(false);
    expect(result.report.diagnostics).toEqual([{ severity: "warning", category: "terraform_diagnostic" }]);
  });

  it("withholds invalid resource types and show-document versions", () => {
    const sentinel = "synthetic-provider-sensitive-value";
    const events = [
      { type: "version", terraform: "1.2.3-secret" },
      { type: "version", terraform: `1.2.3+${sentinel}` },
      { type: "version", terraform: "1.2.3-rc123456" },
      {
        type: "planned_change",
        change: { resource: { addr: "terraform_data.planned", resource_type: sentinel }, action: "update" },
      },
      {
        type: "resource_drift",
        change: { resource: { addr: "terraform_data.drifted", resource_type: sentinel }, action: "update" },
      },
      {
        type: "planned_change",
        change: {
          resource: { addr: "terraform_data.secret", resource_type: "aws_secretsmanager_secret_rotation" },
          action: "create",
        },
      },
      {
        type: "planned_change",
        change: {
          resource: {
            addr: "azurerm_sentinel_data_connector_microsoft_defender_advanced_threat_protection.example",
            resource_type: "azurerm_sentinel_data_connector_microsoft_defender_advanced_threat_protection",
          },
          action: "create",
        },
      },
      { type: "change_summary", changes: { add: 1, change: 1, remove: 0 } },
    ];
    const stream = join(home, "unsafe.jsonl");
    writeFileSync(stream, events.map((event) => JSON.stringify(event)).join("\n"));
    withFakeWrapper();
    const result = tfaxi(["plan", "m", "--full"], { TF_AXI_FIXTURE: stream });
    expect(result.stdout).not.toContain(sentinel);
    expect(result.stdout).not.toContain("1.2.3-secret");
    expect(result.stdout).not.toContain(`1.2.3+${sentinel}`);
    expect(result.stdout).not.toContain("1.2.3-rc123456");
    expect(result.report.version).toBe("terraform unrecognized");
    expect(result.report.unrecognized_versions).toBe(3);
    expect(JSON.stringify(result.report).match(/"type":"unrecognized"/g)).toHaveLength(3);
    expect(result.report.unrecognized_types).toBe(3);
    expect(result.report.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          address: "terraform_data.secret",
          type: "unrecognized",
          risk: "high",
          flags: "secret",
        }),
      ]),
    );
    expect(JSON.stringify(result.report)).toContain(
      '"type":"azurerm_sentinel_data_connector_microsoft_defender_advanced_threat_protection"',
    );

    const document = join(home, "unsafe-show.json");
    writeFileSync(
      document,
      JSON.stringify({
        planned_values: {},
        terraform_version: "1.2.12345678",
        resource_changes: [{ address: "terraform_data.item", type: sentinel, change: { actions: ["update"] } }],
      }),
    );
    const showResult = tfaxi(["plan", "--plan-json", document, "--full"]);
    expect(showResult.stdout).not.toContain(sentinel);
    expect(showResult.stdout).not.toContain("1.2.12345678");
    expect(showResult.report.version).toBe("unrecognized");
    expect(showResult.report.unrecognized_types).toBe(1);
    expect(showResult.report.unrecognized_versions).toBe(1);
    expect(JSON.stringify(showResult.report)).toContain('"type":"unrecognized"');
  });

  it.each(["plan", "drift"])(
    "withholds diagnostics and failed excerpts for %s without environment secrets",
    (command) => {
      withFakeWrapper();
      for (const exit of ["0", "1", "3"]) {
        const result = tfaxi([command, "m"], {
          TF_AXI_FIXTURE: planFixture("provider-sensitive-warning.jsonl"),
          TF_AXI_EXIT_CODE: exit,
          TF_AXI_STDERR: "synthetic-provider-sensitive-value\n",
        });
        expect(result.stdout.includes("synthetic-provider-sensitive-value")).toBe(false);
        if (exit === "3") expect(result.report.error).toBe("failed");
        else expect(result.report.diagnostics).toEqual([{ severity: "warning", category: "terraform_diagnostic" }]);
      }
    },
  );

  it.each(["plan", "drift"])("counts wrapper progress but rejects malformed or truncated %s events", (command) => {
    withFakeWrapper();
    const file = join(home, "progress.jsonl");
    const summary = JSON.stringify({ type: "change_summary", changes: { add: 0, change: 0, remove: 0 } });
    writeFileSync(file, `Running terraform init...\n${summary}\nFinished wrapper\n`);
    const complete = tfaxi([command, "m"], { TF_AXI_FIXTURE: file });
    expect(complete.status).toBe(0);
    expect(complete.report.skipped_wrapper_lines).toBe(2);
    if (command === "plan") {
      const offline = tfaxi(["plan", "--plan-json", file]);
      expect(offline.status).toBe(1);
      expect(offline.report.malformed_lines).toBe(2);
    }
    for (const broken of [`${summary}\n{"type":`, '{"type":', `${summary}\n[]`, `${summary}\n{"missing":"type"}`]) {
      writeFileSync(file, `Running terraform init...\n${broken}\n`);
      const result = tfaxi([command, "m"], { TF_AXI_FIXTURE: file });
      expect(result.status).toBe(1);
      expect(result.report.status).toBe("incomplete");
      expect(result.report.malformed_lines).toBe(1);
    }
    writeFileSync(file, "Running terraform init...\n");
    expect(tfaxi([command, "m"], { TF_AXI_FIXTURE: file }).report.status).toBe("incomplete");
  });
});

describe("plan <module> through the configured runner", () => {
  it("offers a scoped retry, not a count assertion, when a complete stream exits with an error", () => {
    withFakeWrapper();
    const result = tfaxi(["plan", "infra/prod", "--expect", "add=0"], {
      TF_AXI_FIXTURE: planFixture("terraform-1.15.8-no-change.jsonl"),
      TF_AXI_EXIT_CODE: "1",
    });
    expect(result.status).toBe(1);
    expect(result.report.status).toBe("error");
    expect(result.report.help).toEqual([
      "Check the selected plan input and diagnostics, then rerun `terraform-axi plan --expect add=0 infra/prod` before trusting these rows",
    ]);
  });
  it("uses a per-invocation wrapper without changing config and rejects invalid selectors", () => {
    const marker = join(home, "override-called");
    const override = join(home, "override.mjs");
    writeFileSync(
      override,
      `import { appendFileSync, readFileSync } from "node:fs"; appendFileSync(${JSON.stringify(marker)}, "called"); process.stdout.write(readFileSync(process.env.TF_AXI_FIXTURE, "utf8"));`,
    );
    const command = `${process.execPath} ${override} {module}`;
    const result = tfaxi(["plan", "infra/prod", "--wrapper", command], {
      TF_AXI_FIXTURE: planFixture("terraform-1.15.8-no-change.jsonl"),
    });
    expect(result.status).toBe(0);
    expect(result.report.via).toBe("wrapper");
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(home, ".config"))).toBe(false);
    for (const args of [
      ["plan", "infra/prod", "--wrapper", "x;y {module}"],
      ["plan", "infra/prod", "--wrapper", "cmd"],
      ["plan", "infra/prod", "--wrapper", "{module} x"],
      ["plan", "infra/prod", "--wrapper", command, "--binary", "terraform"],
      ["plan", "--plan-json", planFixture("terraform-1.15.8-no-change.jsonl"), "--wrapper", command],
    ])
      expect(tfaxi(args).status).toBe(2);
  });

  it("runs the exact read-only plan argv, treats exit 2 as changes present, and strips TF_CLI_ARGS", () => {
    const log = withFakeWrapper();
    const { status, report } = tfaxi(["plan", "infra/prod", "--expect", "add=4,change=2,destroy=4"], {
      TF_AXI_CALL_LOG: log,
      TF_AXI_FIXTURE: planFixture("terraform-1.15.8-changes.jsonl"),
      TF_AXI_EXIT_CODE: "2",
      TF_CLI_ARGS: "-auto-approve",
      TF_CLI_ARGS_plan: `-out=${join(home, "leak.tfplan")}`,
    });
    expect(status).toBe(0);
    expect(report).toMatchObject({
      module: "infra/prod",
      via: "wrapper",
      status: "planned",
      expect: { status: "pass" },
    });
    const [call, ...rest] = calls(log);
    expect(rest).toEqual([]);
    expect(call!.argv).toEqual(["infra/prod", ...PLAN_ARGS]);
    expect(Object.keys(call!.env).filter((key) => key.startsWith("TF_CLI_ARGS"))).toEqual([]);
    expect(existsSync(join(home, "leak.tfplan"))).toBe(false);
    expect(JSON.stringify(report.help ?? [])).not.toContain("apply");
  });

  it("fails --expect with reasons naming the contributing resources", () => {
    withFakeWrapper();
    const { status, report } = tfaxi(["plan", "infra/prod", "--expect", "add=4,change=2,destroy=0"], {
      TF_AXI_FIXTURE: planFixture("tofu-1.13.1-changes.jsonl"),
      TF_AXI_EXIT_CODE: "2",
    });
    expect(status).toBe(1);
    expect(report.version).toBe("tofu 1.13.1");
    expect(report.expect).toEqual({
      status: "fail",
      reasons: [
        "destroy: expected 0, planned 4 (terraform_data.gone DESTROY delete_because_no_resource_config, terraform_data.cbd REPLACE cannot_update, terraform_data.repl REPLACE cannot_update, terraform_data.triggered REPLACE replace_triggered_by)",
      ],
    });
  });

  it("passes a no-change plan", () => {
    withFakeWrapper();
    const { status, report } = tfaxi(["plan", "m", "--expect", "add=0,change=0,destroy=0"], {
      TF_AXI_FIXTURE: planFixture("terraform-1.15.8-no-change.jsonl"),
    });
    expect(status).toBe(0);
    expect(report).toMatchObject({ status: "planned", changes: "none", expect: { status: "pass" } });
    expect(JSON.stringify(report.help ?? [])).not.toContain("apply");
  });

  it("reports plan errors with diagnostics and masks credential values", () => {
    withFakeWrapper();
    const secret = "fixture-only-value-123";
    const { status, report, stdout } = tfaxi(["plan", "m"], {
      TF_AXI_FIXTURE: planFixture("terraform-1.15.8-error.jsonl"),
      TF_AXI_EXIT_CODE: "1",
      TF_AXI_STDERR: `backend said ${secret}\n`,
    });
    expect(status).toBe(1);
    expect(report.status).toBe("error");
    expect(report.diagnostics).toEqual([{ severity: "error", category: "terraform_diagnostic" }]);
    expect(report.stderr).toEqual({ lines: 1, content: "withheld" });
    expect(stdout).not.toContain(secret);
  });

  it("fails a truncated stream as incomplete instead of trusting partial rows", () => {
    withFakeWrapper();
    const { status, report } = tfaxi(["plan", "m"], {
      TF_AXI_FIXTURE: planFixture("terraform-1.15.8-truncated.jsonl"),
      TF_AXI_EXIT_CODE: "2",
    });
    expect(status).toBe(1);
    expect(report).toMatchObject({ status: "incomplete", malformed_lines: 1 });
  });

  it("runs the raw binary with --binary, bypassing the configured wrapper", () => {
    const log = withFakeWrapper();
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "tofu"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n[ "$1" = version ] && { printf '{"terraform_version":"1.13.1"}\\n'; exit 0; }\ncat '${planFixture("tofu-1.13.1-changes.jsonl")}'\nexit 2\n`,
      { mode: 0o700 },
    );
    const { status, report } = tfaxi(["plan", home, "--binary", "tofu"], { PATH: `${bin}:${process.env.PATH ?? ""}` });
    expect(status).toBe(0);
    expect(report.via).toBeUndefined();
    expect(report.version).toBe("tofu 1.13.1");
    expect(readFileSync(log, "utf8").trim().split("\n").at(-1)).toBe(`-chdir=${home} ${PLAN_ARGS.join(" ")}`);
    expect(JSON.stringify(report.help ?? [])).not.toContain("apply");
  });

  it("kills a plan that outlives --timeout", () => {
    mkdirSync(join(home, ".config", "terraform-axi"), { recursive: true });
    const slow = join(home, "slow");
    writeFileSync(slow, "#!/bin/sh\nsleep 30\n", { mode: 0o700 });
    writeFileSync(
      join(home, ".config", "terraform-axi", "config.json"),
      JSON.stringify({ binary: "auto", modules: [], wrapper: `${slow} {module}` }),
    );
    const started = Date.now();
    const { status, report } = tfaxi(["plan", "m", "--timeout", "1"]);
    expect(status).toBe(1);
    expect(report.error).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("fails a nonzero exit even when the stream looks complete", () => {
    withFakeWrapper();
    const { status, report } = tfaxi(["plan", "m"], {
      TF_AXI_FIXTURE: planFixture("terraform-1.15.8-no-change.jsonl"),
      TF_AXI_EXIT_CODE: "1",
    });
    expect(status).toBe(1);
    expect(report).toMatchObject({ status: "error", exit_code: 1 });
  });

  it("preserves scrubbed non-JSON stdout when a failed plan has no error diagnostic", () => {
    withFakeWrapper();
    const secret = "stdout-secret-value";
    const fixture = join(home, "stdout.jsonl");
    writeFileSync(
      fixture,
      `backend ${secret} failed\n${JSON.stringify({ type: "change_summary", changes: { add: 0, change: 0, remove: 0 } })}\n`,
    );
    const { status, report, stdout } = tfaxi(["plan", "m"], {
      TF_AXI_FIXTURE: fixture,
      TF_AXI_EXIT_CODE: "1",
    });
    expect(status).toBe(1);
    expect(report.stdout).toEqual({ lines: 1, content: "withheld" });
    expect(stdout).not.toContain(secret);
  });

  it("fails a wrapper error that prints no plan, showing its stderr", () => {
    withFakeWrapper();
    const { status, report } = tfaxi(["plan", "m"], {
      TF_AXI_EXIT_CODE: "1",
      TF_AXI_STDERR: "recipe `tf` not found\n",
    });
    expect(status).toBe(1);
    expect(report).toMatchObject({ status: "error", exit_code: 1, stderr: { lines: 1, content: "withheld" } });
  });

  it.each([
    [["plan"], "plan needs a module or --plan-json"],
    [["plan", "m", "--plan-json", "x.json"], "not both"],
    [["plan", "m", "extra"], "unexpected plan argument"],
    [["plan", "m", "--expect", "add=-1"], "negative"],
    [["plan", "m", "--expect", "remove=1"], 'key "remove" is unknown'],
    [["plan", "m", "--timeout", "0"], "--timeout must be a whole number"],
    [["plan", "m", "--timeout", "1.5"], "--timeout must be a whole number"],
    [["plan", "m", "--timeout", "2147484"], "must not exceed 2147483 seconds"],
    [["plan", "m", "--binary", "auto"], "invalid value for --binary"],
    [["plan", "--plan-json", "x.json", "--binary", "tofu"], "apply only to plan <module>"],
  ])("rejects %j before running anything", (args, message) => {
    const log = withFakeWrapper();
    const { status, report } = tfaxi(args, { TF_AXI_CALL_LOG: log });
    expect(status).toBe(2);
    expect(String(report.error)).toContain(message);
    expect(existsSync(log)).toBe(false);
  });
});
