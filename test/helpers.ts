import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Builds and inits a throwaway module. `readonlyLock: false` lets init write a lock file for registry providers. */
export function realModule(files: Record<string, string>, binary = "terraform", readonlyLock = true): string {
  const directory = mkdtempSync(join(tmpdir(), "tfaxi-module-"));
  for (const [name, contents] of Object.entries(files)) {
    const path = join(directory, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, contents, { mode: 0o600 });
  }
  if (!Object.keys(files).some((name) => name.endsWith(".tf"))) {
    writeFileSync(
      join(directory, "main.tf"),
      'terraform {\n  backend "local" {}\n}\nresource "terraform_data" "test" {}\n',
      { mode: 0o600 },
    );
  }
  execFileSync(
    binary,
    ["-chdir=" + directory, "init", "-input=false", ...(readonlyLock ? ["-lockfile=readonly"] : [])],
    {
      encoding: "utf8",
      timeout: 120_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: directory,
        XDG_CONFIG_HOME: join(directory, ".config"),
        TF_IN_AUTOMATION: "1",
        TF_INPUT: "0",
        CHECKPOINT_DISABLE: "1",
      },
    },
  );
  return directory;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Writes an executable at `path` that runs the fake-terraform fixture.
 * Wrapper commands split on whitespace and reject quotes, so a wrapper must find this by name on PATH:
 * the checkout path and the temporary directory may both contain spaces.
 */
export function writeFakeTerraform(path: string): void {
  const fixture = join(import.meta.dirname, "fixtures", "fake-terraform.mjs");
  writeFileSync(path, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fixture)} "$@"\n`, { mode: 0o700 });
}
