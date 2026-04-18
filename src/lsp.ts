import { exec } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import * as process from "node:process";
import * as vscode from "vscode";
import { LanguageClient, type LanguageClientOptions, type ServerOptions } from "vscode-languageclient/node";
import type { ApprovedConfigPaths } from "./ApprovedConfigPaths";
import { getCombinedDprintConfig } from "./config";
import { ancestorDirsContainConfigFile, discoverWorkspaceConfigFiles } from "./configFile";
import { type Environment, RealEnvironment } from "./environment";
import { DprintExecutable } from "./executable/DprintExecutable";
import type { ExtensionBackend } from "./ExtensionBackend";
import type { Logger } from "./logger";
import { ActivatedDisposables } from "./utils";

export function activateLsp(
  logger: Logger,
  approvedPaths: ApprovedConfigPaths,
): ExtensionBackend {
  const resourceStores = new ActivatedDisposables(logger);
  let client: LanguageClient | undefined;

  return {
    isLsp: true,
    async reInitialize() {
      await client?.stop(2_000);
      client = undefined;
      if (!(await workspaceHasConfigFile())) {
        logger.logInfo("Configuration file not found.");
        return;
      }
      // todo: make this handle multiple workspace folders
      const rootUri = vscode.workspace.workspaceFolders?.[0].uri;
      const config = getCombinedDprintConfig(vscode.workspace.workspaceFolders ?? []);

      const environment = new RealEnvironment(logger);
      const cmdPath = await DprintExecutable.resolveCmdPath({
        approvedPaths,
        pathInfo: config.pathInfo,
        cwd: rootUri!,
        configUri: undefined,
        verbose: config.verbose,
        logger,
        environment,
      });

      // Pre-flight: verify the shell can launch `cmdPath`. If we skip this and
      // the subshell fails (most commonly: VSCode didn't inherit the user's
      // shell PATH at startup, so /bin/sh can't find "dprint"), the
      // LanguageClient's default error handler restarts the server 5 times in
      // 3 minutes before giving up, filling the output channel with
      // repeated "command not found" / "connection disposed" blocks.
      if (!(await canLaunchCmd(cmdPath, rootUri!))) {
        await logDprintUnreachableDiagnostic(cmdPath, environment, logger);
        return;
      }

      const args = ["lsp"];
      if (config?.verbose) {
        args.push("--verbose");
      }
      const serverOptions: ServerOptions = {
        command: cmdPath,
        args,
        options: {
          shell: true,
        },
      };
      const clientOptions: LanguageClientOptions = {
        documentSelector: [{ scheme: "file" }],
        outputChannel: logger.getOutputChannel(),
      };
      client = new LanguageClient(
        "dprint",
        serverOptions,
        clientOptions,
      );
      resourceStores.push(client);
      await client.start();
      logger.logInfo("Started experimental language server.");
    },
    async dispose() {
      resourceStores.dispose();
      client = undefined;
    },
    getEditorServicePid() {
      // LSP mode does not use EditorService, so no PID is available
      return undefined;
    },
  };

  async function workspaceHasConfigFile() {
    const configFiles = await discoverWorkspaceConfigFiles({
      maxResults: 1,
      logger,
    });
    if (configFiles.length > 0) {
      return true;
    }
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (workspaceFolder == null) {
      return false;
    }
    return ancestorDirsContainConfigFile(workspaceFolder.uri);
  }
}

/**
 * Probes whether the given command can be launched via the same shell path the
 * LanguageClient will use. Returns false on any failure (exit 127, timeout,
 * permission error, etc.) — we don't try to distinguish causes here, since the
 * diagnostic step below produces a more useful message than we could infer
 * from the exit code alone.
 */
function canLaunchCmd(cmdPath: string, cwd: vscode.Uri): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const quoted = `"${cmdPath.replace(/"/g, "\\\"")}"`;
    exec(`${quoted} -v`, { cwd: cwd.fsPath, encoding: "utf8" }, err => resolve(err == null));
  });
}

/**
 * Logs a diagnostic message explaining why the dprint language server could
 * not be launched. Walks VSCode's inherited PATH and a set of known install
 * locations to help the user understand the state, but does NOT execute any
 * binary it finds — the contents of this function are strictly diagnostic.
 * Its sole job is to point at the most likely cause and a user-driven fix
 * (typically setting `dprint.path`).
 */
async function logDprintUnreachableDiagnostic(
  cmdPath: string,
  environment: Environment,
  logger: Logger,
): Promise<void> {
  const lines: string[] = [
    `Could not launch the dprint language server using '${cmdPath}'.`,
  ];

  const onPath = await findDprintOnPath(environment);
  if (onPath != null) {
    lines.push(
      `  dprint was found at '${onPath}' on PATH, but the shell could not launch it.`,
      `  This can happen when VSCode was started under resource pressure and some`,
      `  other startup step failed transiently. Try "Dprint: Restart" from the command`,
      `  palette, or reload the window. If the problem recurs, set "dprint.path" to`,
      `  '${onPath}' in VSCode settings.`,
    );
  } else {
    const elsewhere = await findDprintInKnownInstallLocations(environment);
    if (elsewhere != null) {
      lines.push(
        `  dprint was not found on VSCode's PATH, but exists at '${elsewhere}'.`,
        `  VSCode appears not to have inherited your shell's PATH. Set "dprint.path"`,
        `  to '${elsewhere}' in VSCode settings, or add its directory to your PATH.`,
      );
    } else {
      lines.push(
        `  dprint was not found on VSCode's PATH or in common install locations.`,
        `  Install dprint (https://dprint.dev/install) or set "dprint.path" in`,
        `  VSCode settings to the absolute path of the binary.`,
      );
    }
  }

  logger.logErrorAndFocus(lines.join("\n"));
}

async function findDprintOnPath(environment: Environment): Promise<string | undefined> {
  const pathEnv = process.env.PATH;
  if (!pathEnv) {
    return undefined;
  }
  const isWindows = environment.platform() === "win32";
  const separator = isWindows ? ";" : ":";
  const names = isWindows
    ? ((process.env.PATHEXT?.split(";").filter(e => e.length > 0)
      ?? [".EXE", ".CMD", ".BAT"]).map(ext => "dprint" + ext))
    : ["dprint"];
  for (const dir of pathEnv.split(separator)) {
    if (dir.length === 0) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await environment.fileExists(vscode.Uri.file(candidate))) {
        return candidate;
      }
    }
  }
  return undefined;
}

async function findDprintInKnownInstallLocations(environment: Environment): Promise<string | undefined> {
  const platform = environment.platform();
  if (platform === "win32") {
    return undefined;
  }
  const home = os.homedir();
  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push("/opt/homebrew/bin/dprint"); // Homebrew on Apple Silicon
    candidates.push("/usr/local/bin/dprint"); // Homebrew on Intel / generic /usr/local
    candidates.push("/opt/local/bin/dprint"); // MacPorts
  } else {
    candidates.push("/usr/local/bin/dprint");
    candidates.push("/usr/bin/dprint");
    candidates.push("/home/linuxbrew/.linuxbrew/bin/dprint"); // Linuxbrew
  }
  candidates.push(path.join(home, ".cargo", "bin", "dprint"));
  candidates.push(path.join(home, ".local", "bin", "dprint"));
  for (const candidate of candidates) {
    if (await environment.fileExists(vscode.Uri.file(candidate))) {
      return candidate;
    }
  }
  return undefined;
}
