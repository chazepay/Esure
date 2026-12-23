/**
 * Tests for shell completion generation (#158):
 *   - PowerShell Register-ArgumentCompleter output
 *   - Fish completion output
 *   - Consistent rejection of unsupported shells
 *   - Spaces in option names handled safely (no word-splitting)
 *   - Snapshot of generated output for regression detection
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateCompletions,
  SUPPORTED_SHELLS,
  type SupportedShell,
} from "../src/cli.js";

// ─────────────────────────────────────────────────────────────────────────────
// Unit tests — generateCompletions()
// ─────────────────────────────────────────────────────────────────────────────

describe("generateCompletions unit tests (#158)", () => {
  describe("bash", () => {
    it("emits a valid bash completion function", () => {
      const script = generateCompletions("bash");
      expect(script).toContain("_esure_complete()");
      expect(script).toContain("complete -F _esure_complete esure");
      expect(script).toContain("COMPREPLY=");
    });

    it("includes all supported commands", () => {
      const script = generateCompletions("bash");
      for (const cmd of ["list", "validate", "init", "run", "run-suite", "completions", "doctor"]) {
        expect(script).toContain(cmd);
      }
    });

    it("includes all supported options", () => {
      const script = generateCompletions("bash");
      for (const opt of ["--help", "--output", "--ascii", "--fail-fast", "--report-file", "--junit"]) {
        expect(script).toContain(opt);
      }
    });

    it("quotes the current word correctly to handle spaces in paths", () => {
      const script = generateCompletions("bash");
      // compgen -f must receive a quoted argument so paths with spaces work
      expect(script).toContain('compgen -f -- "${cur}"');
    });

    it("triggers file completion for run, validate, and init subcommands", () => {
      const script = generateCompletions("bash");
      expect(script).toContain("run|validate|init");
    });
  });

  describe("zsh", () => {
    it("emits a valid zsh completion script", () => {
      const script = generateCompletions("zsh");
      expect(script).toContain("#compdef esure");
      expect(script).toContain("_esure()");
      expect(script).toContain("_describe");
    });

    it("includes all supported commands", () => {
      const script = generateCompletions("zsh");
      for (const cmd of ["list", "validate", "init", "run", "run-suite", "completions", "doctor"]) {
        expect(script).toContain(cmd);
      }
    });

    it("includes all supported options", () => {
      const script = generateCompletions("zsh");
      for (const opt of ["--help", "--output", "--ascii", "--fail-fast"]) {
        expect(script).toContain(opt);
      }
    });
  });

  describe("fish", () => {
    it("emits a fish completion script", () => {
      const script = generateCompletions("fish");
      expect(script).toContain("complete -c esure");
      expect(script).toContain("__fish_use_subcommand");
      expect(script).toContain("__fish_seen_subcommand_from");
    });

    it("includes all supported commands as individual complete lines", () => {
      const script = generateCompletions("fish");
      for (const cmd of ["list", "validate", "init", "run", "run-suite", "completions", "doctor"]) {
        expect(script).toContain(`-a '${cmd}'`);
      }
    });

    it("includes all supported options as individual complete lines", () => {
      const script = generateCompletions("fish");
      for (const opt of ["help", "output", "ascii", "fail-fast", "report-file", "junit"]) {
        expect(script).toContain(`-l '${opt}'`);
      }
    });

    it("adds file completion for run, validate, init subcommands", () => {
      const script = generateCompletions("fish");
      for (const cmd of ["run", "validate", "init"]) {
        expect(script).toContain(`__fish_seen_subcommand_from ${cmd}`);
      }
    });

    it("does not contain bare option strings without quoting (space-safe)", () => {
      const script = generateCompletions("fish");
      // Each option must appear inside single quotes in a complete invocation
      // so an option like --fail-fast never breaks word splitting
      expect(script).toContain("-l 'fail-fast'");
      expect(script).toContain("-l 'report-file'");
    });

    it("includes installation instructions as a comment", () => {
      const script = generateCompletions("fish");
      expect(script).toContain("~/.config/fish/completions/esure.fish");
    });
  });

  describe("powershell", () => {
    it("emits a Register-ArgumentCompleter block", () => {
      const script = generateCompletions("powershell");
      expect(script).toContain("Register-ArgumentCompleter");
      expect(script).toContain("-Native");
      expect(script).toContain("-CommandName");
    });

    it("targets the esure command", () => {
      const script = generateCompletions("powershell");
      expect(script).toContain("@('esure')");
    });

    it("includes all supported commands as single-quoted array elements", () => {
      const script = generateCompletions("powershell");
      for (const cmd of ["list", "validate", "init", "run", "run-suite", "completions", "doctor"]) {
        expect(script).toContain(`'${cmd}'`);
      }
    });

    it("includes all supported options as single-quoted array elements", () => {
      const script = generateCompletions("powershell");
      for (const opt of ["--help", "--output", "--ascii", "--fail-fast", "--report-file", "--junit"]) {
        expect(script).toContain(`'${opt}'`);
      }
    });

    it("includes bounded bundled scenario IDs", () => {
      const script = generateCompletions("powershell", ["xlm-payment", "issued-asset-payment"]);
      expect(script).toContain("'xlm-payment'");
      expect(script).toContain("'issued-asset-payment'");
    });

    it("escapes apostrophes in scenario IDs", () => {
      const script = generateCompletions("powershell", ["bad'name"]);
      expect(script).not.toContain("'bad'name'");
    });

    it("handles options with hyphens safely (no unquoted concatenation)", () => {
      const script = generateCompletions("powershell");
      // All options must be wrapped in single quotes — never bare
      expect(script).toContain("'--fail-fast'");
      expect(script).toContain("'--report-file'");
    });

    it("adds file path completion for run, validate, init subcommands", () => {
      const script = generateCompletions("powershell");
      expect(script).toContain("'run', 'validate', 'init'");
    });

    it("quotes completions that contain spaces", () => {
      const script = generateCompletions("powershell");
      // The scriptblock quotes completions with spaces using single-quotes
      expect(script).toContain("if ($completion -match ' ')");
    });

    it("includes Windows usage example comment", () => {
      const script = generateCompletions("powershell");
      expect(script).toContain("Out-File -Encoding UTF8");
      expect(script).toContain("Invoke-Expression");
    });

    it("includes installation instructions for profile", () => {
      const script = generateCompletions("powershell");
      expect(script).toContain("$PROFILE");
    });
  });

  describe("SUPPORTED_SHELLS constant", () => {
    it("includes bash, zsh, fish, and powershell", () => {
      expect(SUPPORTED_SHELLS).toContain("bash");
      expect(SUPPORTED_SHELLS).toContain("zsh");
      expect(SUPPORTED_SHELLS).toContain("fish");
      expect(SUPPORTED_SHELLS).toContain("powershell");
    });

    it("does not include unsupported shells", () => {
      expect(SUPPORTED_SHELLS).not.toContain("tcsh");
      expect(SUPPORTED_SHELLS).not.toContain("ksh");
      expect(SUPPORTED_SHELLS).not.toContain("csh");
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Shell-injection safety (#shell-safety)
//
// The generated scripts are sourced by the user's shell. Any unquoted
// metacharacter in a command or option name would execute arbitrary code.
// These tests verify the current output is safe and lock down the quoting
// contract per shell so regressions are caught immediately.
// ─────────────────────────────────────────────────────────────────────────────

describe("shell-injection safety (#shell-safety)", () => {
  /**
   * Characters that would be dangerous if unquoted in a shell script.
   * This covers the most common injection vectors:
   *   $(...) / `...`  — command substitution
   *   ;               — command separator
   *   &               — background / AND operator
   *   |               — pipe
   *   >               — redirection
   *   \n              — newline (can inject a second command)
   *   \0              — null byte (truncates strings in some contexts)
   */
  const DANGEROUS_PATTERNS = [
    /\$\(/,          // $( command substitution
    /`[^`]*`/,       // backtick command substitution
    /;[^"']/,        // bare semicolon (not inside a string literal)
    /&&(?!\s*[a-z])/, // bare && (not part of a word)
    /\|\|/,          // bare ||
    />[^=]/,         // bare redirection (not >= etc.)
    /\$\{/,          // ${var} variable expansion
  ];

  it.each(["bash", "zsh", "fish", "powershell"] as SupportedShell[])(
    "%s output contains no unquoted command-substitution payloads",
    (shell) => {
      const script = generateCompletions(shell);
      // $() and backtick substitution must never appear outside a comment line
      const nonCommentLines = script
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"));
      const joined = nonCommentLines.join("\n");
      expect(joined).not.toMatch(/\$\([^)]*\)/);
      expect(joined).not.toMatch(/`[^`]+`/);
    },
  );

  it.each(["bash", "zsh", "fish", "powershell"] as SupportedShell[])(
    "%s output does not embed a semicolon-separated injection in a command list",
    (shell) => {
      const script = generateCompletions(shell);
      // A semicolon immediately followed by a word boundary could inject a command.
      // Legitimate semicolons only appear inside quoted strings or at end of lines.
      // We check that no unquoted ";<identifier>" sequence appears.
      const nonCommentLines = script
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      // semicolons that are NOT inside single- or double-quoted strings
      // are only acceptable when they terminate a shell statement (followed by
      // whitespace or end-of-line). The regex below catches ;word (injected cmd).
      expect(nonCommentLines).not.toMatch(/;[a-zA-Z_$]/);
    },
  );

  it.each(["bash", "zsh", "fish", "powershell"] as SupportedShell[])(
    "%s output does not contain null bytes or literal newlines inside string literals",
    (shell) => {
      const script = generateCompletions(shell);
      expect(script).not.toContain("\x00");
      // Literal \n inside a quoted string would break the surrounding statement
      expect(script).not.toMatch(/"[^"]*\n[^"]*"/);
    },
  );

  it.each(["bash", "zsh", "fish", "powershell"] as SupportedShell[])(
    "%s: every command name is wrapped in shell-appropriate quotes",
    (shell) => {
      const script = generateCompletions(shell);
      const commands = ["list", "validate", "init", "run", "run-suite", "completions", "doctor"];
      if (shell === "bash" || shell === "zsh") {
        // Commands must appear inside double-quoted array elements: "list", "run-suite", etc.
        for (const cmd of commands) {
          expect(script).toContain(`"${cmd}"`);
        }
      } else if (shell === "fish") {
        // Commands appear as: -a 'list'  or  __fish_seen_subcommand_from run
        for (const cmd of commands) {
          // Each non-file-completion command is wrapped: -a 'cmd'
          const hasQuotedArg = script.includes(`-a '${cmd}'`);
          const hasSubcmdRef = script.includes(`subcommand_from ${cmd}`);
          expect(hasQuotedArg || hasSubcmdRef).toBe(true);
        }
      } else {
        // powershell: commands appear as single-quoted array elements: 'list'
        for (const cmd of commands) {
          expect(script).toContain(`'${cmd}'`);
        }
      }
    },
  );

  it.each(["bash", "zsh", "fish", "powershell"] as SupportedShell[])(
    "%s: every option flag is wrapped in shell-appropriate quotes",
    (shell) => {
      const script = generateCompletions(shell);
      const options = ["--help", "--output", "--ascii", "--fail-fast", "--report-file", "--junit"];
      if (shell === "bash" || shell === "zsh") {
        for (const opt of options) {
          expect(script).toContain(`"${opt}"`);
        }
      } else if (shell === "fish") {
        // Options appear as: -l 'help', -l 'fail-fast', etc.
        for (const opt of options) {
          const bare = opt.replace(/^--/, "");
          expect(script).toContain(`-l '${bare}'`);
        }
      } else {
        // powershell: options as: '--help', '--fail-fast'
        for (const opt of options) {
          expect(script).toContain(`'${opt}'`);
        }
      }
    },
  );

  it("bash: compgen -W receives its word list as a quoted variable, not a bare substitution", () => {
    const script = generateCompletions("bash");
    // The safe pattern is: compgen -W "${cmds}" -- "${cur}"
    // The unsafe pattern would be: compgen -W $(echo ...) or compgen -W `...`
    expect(script).toContain('compgen -W "${cmds}"');
    expect(script).toContain('compgen -W "${opts}"');
    // Must not use command substitution to build the word list
    expect(script).not.toMatch(/compgen -W \$\(/);
    expect(script).not.toMatch(/compgen -W `/);
  });

  it("bash: file completion uses compgen -f, not an eval or exec call", () => {
    const script = generateCompletions("bash");
    // Safe: $(compgen -f -- "${cur}") — compgen is a shell builtin, not exec
    expect(script).toContain("compgen -f");
    // Must not use eval with user-controlled input
    expect(script).not.toMatch(/\beval\b.*\$\{?cur/);
  });

  it("powershell: script uses CompletionResult, not Invoke-Expression or &", () => {
    const script = generateCompletions("powershell");
    expect(script).toContain("CompletionResult");
    // The generated script should never call Invoke-Expression with a variable
    // (the comment mentions it, but the Register block itself must not)
    const registerBlock = script.substring(script.indexOf("Register-ArgumentCompleter"));
    expect(registerBlock).not.toMatch(/Invoke-Expression\s+\$/);
    expect(registerBlock).not.toMatch(/iex\s+\$/i);
  });

  it("powershell: Get-ChildItem path completion uses -ErrorAction SilentlyContinue, not eval", () => {
    const script = generateCompletions("powershell");
    expect(script).toContain("Get-ChildItem");
    expect(script).toContain("SilentlyContinue");
    expect(script).not.toMatch(/Get-ChildItem.*\$\(.*\)/);
  });

  it("zsh: _describe receives quoted arrays, not bare variable expansion", () => {
    const script = generateCompletions("zsh");
    // The commands and options arrays must be declared with quoted elements
    expect(script).toContain("local -a commands=(");
    expect(script).toContain("local -a options=(");
    // No bare $() inside the array declarations
    const arrayDecls = script.match(/local -a \w+=\([\s\S]*?\)/g) ?? [];
    for (const decl of arrayDecls) {
      expect(decl).not.toMatch(/\$\(/);
    }
  });

  it("fish: completion lines use -f (no-files) flag to prevent arbitrary path injection", () => {
    const script = generateCompletions("fish");
    // Every command-level complete line must carry -f
    const commandLines = script
      .split("\n")
      .filter((line) => line.includes("__fish_use_subcommand") && line.includes("complete"));
    expect(commandLines.length).toBeGreaterThan(0);
    for (const line of commandLines) {
      expect(line).toContain("-f");
    }
  });

  describe("representative ID characters that must never produce executable output", () => {
    /**
     * These tests document what WOULD happen if a hostile string reached the
     * generators — they verify the current constants are safe and act as
     * canaries if the COMPLETION_COMMANDS or COMPLETION_OPTIONS arrays ever
     * include user-supplied values.
     */

    const INJECTION_PROBES = [
      "$(reboot)",
      "`rm -rf /`",
      "run; reboot",
      "run && evil",
      "--opt$(id)",
      "'--opt'; evil",
      '"--opt"; evil',
    ];

    it("bash output does not contain any injection probe string", () => {
      const script = generateCompletions("bash");
      for (const probe of INJECTION_PROBES) {
        expect(script).not.toContain(probe);
      }
    });

    it("zsh output does not contain any injection probe string", () => {
      const script = generateCompletions("zsh");
      for (const probe of INJECTION_PROBES) {
        expect(script).not.toContain(probe);
      }
    });

    it("fish output does not contain any injection probe string", () => {
      const script = generateCompletions("fish");
      for (const probe of INJECTION_PROBES) {
        expect(script).not.toContain(probe);
      }
    });

    it("powershell output does not contain any injection probe string", () => {
      const script = generateCompletions("powershell");
      for (const probe of INJECTION_PROBES) {
        expect(script).not.toContain(probe);
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Generation snapshots (regression detection)
// ─────────────────────────────────────────────────────────────────────────────

describe("completion generation snapshots (#158)", () => {
  it.each(["bash", "zsh", "fish", "powershell"] as SupportedShell[])(
    "%s snapshot matches expected structure",
    (shell) => {
      const script = generateCompletions(shell);
      // All scripts must be non-empty strings
      expect(typeof script).toBe("string");
      expect(script.length).toBeGreaterThan(100);
      // All scripts must mention the esure command name
      expect(script).toContain("esure");
      // All scripts must list at least one command
      expect(script).toContain("run-suite");
      // All scripts must end with a newline
      expect(script.endsWith("\n")).toBe(true);
    },
  );

  it("bash and zsh scripts are distinct", () => {
    expect(generateCompletions("bash")).not.toBe(generateCompletions("zsh"));
  });

  it("fish and powershell scripts are distinct from each other and from bash/zsh", () => {
    const scripts = SUPPORTED_SHELLS.map((s) => generateCompletions(s));
    const unique = new Set(scripts);
    expect(unique.size).toBe(SUPPORTED_SHELLS.length);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CLI integration via invokeCli
// ─────────────────────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  createRegistry: vi.fn(),
}));

vi.mock("@esure/backend/src/scenarios.js", () => ({
  createScenarioRegistry: mocks.createRegistry,
}));

async function waitForExitCode(timeoutMs = 5000): Promise<number | undefined> {
  const start = Date.now();
  while (process.exitCode === undefined && Date.now() - start < timeoutMs) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return process.exitCode;
}

async function invokeCli(...args: string[]): Promise<{ code: number | undefined; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  process.argv = ["node", "cli.ts", ...args];
  process.exitCode = undefined;

  const logSpy = vi.spyOn(console, "log").mockImplementation((...v) => { out.push(v.join(" ")); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...v) => { err.push(v.join(" ")); });

  vi.resetModules();
  await import("../src/cli.js");
  const code = await waitForExitCode();

  logSpy.mockRestore();
  errSpy.mockRestore();
  process.argv = originalArgv;
  process.exitCode = originalExitCode;

  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("completions CLI command (#158)", () => {
  beforeEach(() => {
    mocks.createRegistry.mockReturnValue({ list: vi.fn().mockReturnValue([]), find: vi.fn() });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["bash", "zsh", "fish", "powershell"] as SupportedShell[])(
    "completions %s exits 0 and prints script to stdout",
    async (shell) => {
      const { code, stdout, stderr } = await invokeCli("completions", shell);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toContain("esure");
    },
  );

  it("rejects an unsupported shell with exit code 1", async () => {
    const { code, stderr } = await invokeCli("completions", "tcsh");
    expect(code).toBe(1);
    expect(stderr).toContain("Unsupported shell");
    expect(stderr).toContain("bash");
    expect(stderr).toContain("zsh");
    expect(stderr).toContain("fish");
    expect(stderr).toContain("powershell");
  });

  it("rejects missing shell argument with exit code 1", async () => {
    const { code, stderr } = await invokeCli("completions");
    expect(code).toBe(1);
    expect(stderr).toContain("Missing shell argument");
  });

  it("powershell output contains Register-ArgumentCompleter", async () => {
    const { code, stdout } = await invokeCli("completions", "powershell");
    expect(code).toBe(0);
    expect(stdout).toContain("Register-ArgumentCompleter");
  });

  it("fish output contains complete -c esure", async () => {
    const { code, stdout } = await invokeCli("completions", "fish");
    expect(code).toBe(0);
    expect(stdout).toContain("complete -c esure");
  });
});
