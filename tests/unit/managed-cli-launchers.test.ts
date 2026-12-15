import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess, { type ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { resolveCodexSpawn, runLaunchCodexCommand } from "../../bin/cli/commands/launch-codex.mjs";
import { resolveClaudeSpawn, runLaunchCommand } from "../../bin/cli/commands/launch.mjs";
import { resolveManagedCliSpawn } from "../../bin/cli/utils/managedCliSpawn.mjs";
import { buildRunPlan } from "../../bin/cli/commands/run.mjs";
import codexAdapter from "../../bin/cli/launch/adapters/codex.mjs";
import { probeTool, resolveBinary } from "../../bin/cli/launch/core/resolve-bin.mjs";
import { executeStep } from "../../bin/cli/launch/core/pipeline/execute-step.mjs";
import { AcpManager } from "../../src/lib/acp/manager.ts";
import { detectInstalledAgents, setCustomAgents } from "../../src/lib/acp/registry.ts";
import { getManagedCliDefinition } from "../../src/shared/services/managedCliRuntimeCore.mjs";
import { resolveManagedCliInvocation } from "../../src/shared/services/managedCliLaunch.ts";
import {
  getCliRuntimeStatus,
  getLookupEnv,
  locateCommandCandidate,
} from "../../src/shared/services/cliRuntime.ts";
import {
  getQoderCliCommand,
  resolveQoderCliInvocation,
  __clearQoderCliInvocationCache,
} from "../../open-sse/services/qoderCliResolve.ts";
import {
  disposeQoderAcpProcesses,
  getQoderAcpProcessCount,
  runQoderAcpPrompt,
} from "../../open-sse/services/qoderCliAcp.ts";

let dataDir: string;
const savedEnv = Object.fromEntries(
  ["DATA_DIR", "CLI_CODEX_BIN", "CLI_CLAUDE_BIN", "CLI_QODER_BIN"].map((key) => [
    key,
    process.env[key],
  ])
);
const managers: AcpManager[] = [];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "managed cli launch "));
  process.env.DATA_DIR = dataDir;
  delete process.env.CLI_CODEX_BIN;
  delete process.env.CLI_CLAUDE_BIN;
  delete process.env.CLI_QODER_BIN;
});

afterEach(() => {
  for (const manager of managers.splice(0)) manager.killAll();
  disposeQoderAcpProcesses();
  setCustomAgents([]);
  mock.restoreAll();
  syncBuiltinESMExports();
  __clearQoderCliInvocationCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill() {
    this.emit("exit", 0, null);
    return true;
  }
}

function activate(
  toolId: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
  content?: Buffer
) {
  const definition = getManagedCliDefinition(toolId)!;
  const installationId = `${version}-${randomUUID()}`;
  const root = path.join(dataDir, "cli-runtimes", toolId);
  const prefix = path.join(root, "versions", installationId);
  const packageDir = path.join(prefix, "node_modules", ...definition.packageName.split("/"));
  const binDir = path.join(prefix, "node_modules", ".bin");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const entry = path.join(packageDir, content ? "cli" : "cli.js");
  fs.writeFileSync(entry, content || "#!/usr/bin/env node\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({
      name: definition.packageName,
      version,
      bin: { [definition.binary]: path.basename(entry) },
    })
  );
  const command = path.join(binDir, `${definition.binary}${platform === "win32" ? ".cmd" : ""}`);
  fs.writeFileSync(command, "#!/usr/bin/env node\n// Synthetic npm shim.\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(root, "active.json"),
    JSON.stringify({
      version,
      installationId,
      updatedAt: new Date().toISOString(),
    })
  );
  return { command, entry };
}

test("Codex and Claude launchers select the activated private runtime on every launch", async () => {
  for (const [id, resolveSpawn] of [
    ["codex", resolveCodexSpawn],
    ["claude", resolveClaudeSpawn],
  ] as const) {
    const old = activate(id, "1.2.3", "linux");
    assert.equal((await resolveSpawn("linux")).command, old.command);
    const next = activate(id, "1.2.4", "linux");
    assert.equal((await resolveSpawn("linux")).command, next.command);
    assert.ok(fs.existsSync(old.command), "activation leaves old sessions' files intact");
  }
});

test("explicit binary overrides prevent managed runtime selection", async () => {
  activate("codex", "1.2.3", "linux");
  activate("claude", "1.2.3", "linux");
  process.env.CLI_CODEX_BIN = "/operator/codex";
  process.env.CLI_CLAUDE_BIN = "/operator/claude";
  assert.equal(resolveManagedCliSpawn("codex", "linux"), null);
  assert.equal(resolveManagedCliSpawn("claude", "linux"), null);
  assert.equal((await resolveCodexSpawn("linux")).command, "/operator/codex");
  assert.equal((await resolveClaudeSpawn("linux")).command, "/operator/claude");
});

test("core and legacy launchers honor native Windows overrides before managed or PATH", async () => {
  activate("codex", "1.2.3", "win32");
  const command = path.join(dataDir, "Operator Tools codex.exe");
  fs.writeFileSync(command, "MZfixture", { mode: 0o755 });
  const probe = () => assert.fail("an explicit executable needs no PATH lookup");
  const bin = await resolveBinary(codexAdapter, {
    platform: "win32",
    env: { CLI_CODEX_BIN: command },
    probe,
  });
  assert.equal(bin.command, command);
  assert.equal(bin.shell, false);
  process.env.CLI_CODEX_BIN = command;
  assert.deepEqual(await resolveCodexSpawn("win32", { probe }), { command, shell: undefined });
});

test("a bare Windows override probes the requested name, not the managed tool", async () => {
  activate("claude", "1.2.3", "win32");
  process.env.CLI_CLAUDE_BIN = "other-claude";
  const command = "C:\\Operator Tools\\other-claude.exe";
  const probe = async (name: string) => {
    assert.equal(name, "other-claude");
    return command;
  };
  assert.deepEqual(await resolveClaudeSpawn("win32", { probe }), { command, shell: undefined });
});

test("core checks only the override and never reports a missing executable as installed", async () => {
  activate("codex", "1.2.3", "linux");
  const env = { CLI_CODEX_BIN: "custom-codex" };
  const probes: string[] = [];
  await assert.rejects(
    resolveBinary(codexAdapter, {
      platform: "linux",
      env,
      which: (name: string) => {
        probes.push(name);
        return null;
      },
    }),
    { code: "ToolNotFound" }
  );
  assert.deepEqual(probes, ["custom-codex"]);
});

test("an invalid override cannot select a managed fallback or disrupt other ACP probes", async () => {
  activate("codex", "1.2.3", "win32");
  process.env.CLI_CODEX_BIN = "relative/codex.cmd";
  await assert.rejects(resolveCodexSpawn("win32"), /CLI_CODEX_BIN/);
  mock.method(os, "platform", () => "win32");
  mock.method(childProcess, "execFileSync", () => "cli 1.2.3");
  mock.method(childProcess, "spawn", () => assert.fail("must not launch a rejected override"));
  syncBuiltinESMExports();
  const agents = detectInstalledAgents();
  assert.equal(agents.find((agent) => agent.id === "codex")?.installed, false);
  assert.equal(agents.find((agent) => agent.id === "claude")?.installed, true);
  process.env.CLI_CODEX_BIN = "C:\\Tools\\codex.cmd";
  assert.equal((await resolveCodexSpawn("win32")).shell, true);
  const manager = new AcpManager();
  managers.push(manager);
  assert.throws(() => manager.spawn("codex"), /shell-free/);
});

test("core probes and executes the same Windows entry across a pointer switch", async () => {
  const old = activate("codex", "1.2.3", "win32");
  const resolve = () =>
    resolveBinary(codexAdapter, {
      platform: "win32",
      probe: () => assert.fail("a managed entry needs no PATH lookup"),
    });
  const bin = await resolve();
  const calls: string[][] = [];
  const deps = {
    cacheDir: dataDir,
    platform: "win32",
    runVersion: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return `codex-cli 1.2.${calls.length + 2}`;
    },
  };
  const probed = await probeTool(codexAdapter, bin, deps);
  assert.equal(probed.version, "1.2.3");
  const next = activate("codex", "1.2.4", "win32");
  assert.equal((await probeTool(codexAdapter, await resolve(), deps)).version, "1.2.4");
  const plan = { argv: ["--model", "a & b"] };
  const execute = async (child: typeof plan, options: { command: string; shell: boolean }) => {
    assert.equal(options.shell, false);
    calls.push([options.command, ...child.argv]);
    return { exitCode: 0 };
  };
  await executeStep(
    { deps: { execute }, dataDir, cwd: dataDir, tool: "codex", flags: {}, adapter: {} },
    { session: {} },
    { plan, ctx: { gateway: { origin: "local" } }, bin, probed }
  );
  assert.deepEqual(calls, [
    [process.execPath, old.entry, "--version"],
    [process.execPath, next.entry, "--version"],
    [process.execPath, old.entry, "--model", "a & b"],
  ]);
  assert.deepEqual(plan.argv, ["--model", "a & b"]);
});

test("Windows managed JavaScript entries use Node directly with path spaces preserved", async () => {
  const installed = activate("codex", "1.2.3", "win32");
  const spec = await resolveCodexSpawn("win32");
  assert.equal(spec.command, process.execPath);
  assert.deepEqual(spec.argsPrefix, [installed.entry]);
  assert.equal(spec.shell, undefined);
});

test("Windows managed native executables are spawned directly without cmd.exe", async () => {
  const installed = activate("claude", "1.2.3", "win32", Buffer.from("MZfixture"));
  const spec = await resolveClaudeSpawn("win32");
  assert.equal(spec.command, installed.entry);
  assert.deepEqual(spec.argsPrefix, []);
  assert.equal(spec.shell, undefined);
});

test("unsupported managed entries leave Windows native and shim fallbacks intact", async () => {
  activate("codex", "1.2.3", "win32", Buffer.from("#!/bin/sh\n"));
  assert.equal(resolveManagedCliSpawn("codex", "win32"), null);
  const command = "C:\\Native Tools\\codex.exe";
  assert.deepEqual(
    await resolveBinary(codexAdapter, { platform: "win32", probe: () => ["codex.cmd", command] }),
    { command, shell: false }
  );
  assert.deepEqual(await resolveCodexSpawn("win32", { probe: async () => command }), {
    command,
    shell: undefined,
  });
  assert.deepEqual(await resolveCodexSpawn("win32", { probe: async () => null }), {
    command: "codex.cmd",
    shell: true,
  });
});

test("runtime status reports an unsupported managed Windows entry as not runnable", async () => {
  mock.method(os, "platform", () => "win32");
  const installed = activate("codex", "1.2.3", "win32", Buffer.from("#!/bin/sh\n"));
  // No external fallback on PATH, even on hosts with Codex installed.
  mock.method(childProcess, "spawn", () => {
    const child = new FakeChild();
    queueMicrotask(() => child.emit("close", 1));
    return child;
  });
  syncBuiltinESMExports();
  const status = await getCliRuntimeStatus("codex");
  assert.equal(status.commandPath, installed.command);
  assert.equal(status.runnable, false);
  assert.equal(status.reason, "healthcheck_failed");
});

test("managed runtime probes preserve argument boundaries without a Windows shell", () => {
  mock.method(os, "platform", () => "win32");
  const installed = activate("codex", "1.2.3", "win32");
  const args = ["debug", "path with spaces & punctuation", "--version"];
  assert.deepEqual(resolveManagedCliInvocation(installed.command, args), {
    command: process.execPath,
    args: [installed.entry, ...args],
    useShell: false,
  });
  assert.deepEqual(args, ["debug", "path with spaces & punctuation", "--version"]);
  assert.equal(resolveManagedCliInvocation("/unmanaged/codex", args), null);
  activate("codex", "1.2.4", "win32");
  assert.equal(resolveManagedCliInvocation(installed.command, args), null);
});

test("managed runtime probes do not replace an explicit override", () => {
  const installed = activate("codex", "1.2.3");
  process.env.CLI_CODEX_BIN = installed.command;
  assert.equal(resolveManagedCliInvocation(installed.command, ["--version"]), null);
});

test("a managed command already selected for discovery stays shell-free across activation", async () => {
  mock.method(os, "platform", () => "win32");
  const installed = activate("codex", "1.2.3", "win32");
  const located = await locateCommandCandidate(["codex"], getLookupEnv(), "codex");
  assert.equal(located.commandPath, installed.command);
  activate("codex", "1.2.4", "win32");
  assert.deepEqual(resolveManagedCliInvocation(installed.command, ["--version"], located.managed), {
    command: process.execPath,
    args: [installed.entry, "--version"],
    useShell: false,
  });
});

test("standalone launcher modules resolve the same managed pointer without a TypeScript loader", () => {
  const installed = activate("codex", "1.2.3");
  const result = childProcess.execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const { resolveCodexSpawn } = await import(process.argv[1]); process.stdout.write(JSON.stringify(await resolveCodexSpawn(process.platform)));",
      new URL("../../bin/cli/commands/launch-codex.mjs", import.meta.url).href,
    ],
    { encoding: "utf8", env: { ...process.env }, timeout: 10_000 }
  );
  const spec = JSON.parse(result);
  assert.equal(spec.command, process.platform === "win32" ? process.execPath : installed.command);
});

test("legacy launches pass the same managed Windows entry as their dry-run plans", async () => {
  const platform = mock.method(os, "platform", () => "win32");
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    const calls: string[][] = [];
    mock.method(globalThis, "fetch", async () => Response.json({}));
    mock.method(childProcess, "spawn", (command: string, args: string[]) => {
      calls.push([command, ...args]);
      const child = new FakeChild();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    });
    syncBuiltinESMExports();
    const opts = { remote: "http://localhost:20128", apiKey: "test-only" };
    for (const [id, run] of [
      ["codex", runLaunchCodexCommand],
      ["claude", runLaunchCommand],
    ] as const) {
      const installed = activate(id, "1.2.3", "win32");
      const args = ["--version", "two words & more"];
      const plan = await buildRunPlan(id, opts, args);
      assert.equal(plan.command, process.execPath);
      assert.equal(plan.args[0], installed.entry);
      assert.deepEqual(plan.args.slice(-2), args);
      assert.equal(plan.shell, undefined);
      assert.equal(await run(opts, args), 0);
      assert.deepEqual(calls.at(-1), [plan.command, ...plan.args]);
    }
  } finally {
    Object.defineProperty(process, "platform", descriptor);
    platform.mock.restore();
  }
});

test("ACP launches use the new managed runtime while existing sessions stay alive", () => {
  const calls: string[][] = [];
  mock.method(childProcess, "spawn", (command: string, args: string[]) => {
    calls.push([command, ...args]);
    return new FakeChild();
  });
  syncBuiltinESMExports();
  const manager = new AcpManager();
  managers.push(manager);
  const old = activate("codex", "1.2.3");
  const first = manager.spawn("codex");
  const next = activate("codex", "1.2.4");
  manager.spawn("codex");
  assert.deepEqual(
    calls,
    [old, next].map(({ entry, command }) =>
      process.platform === "win32" ? [process.execPath, entry, "--quiet"] : [command, "--quiet"]
    )
  );
  assert.equal(first.alive, true);
});

test("ACP probes and launches the selected entry, then observes an operator override", () => {
  mock.method(os, "platform", () => "win32");
  const calls: string[][] = [];
  const managed = activate("codex", "1.2.3", "win32");
  const override = "C:\\Operator Tools\\codex.exe";
  mock.method(childProcess, "execFileSync", (command: string, args: string[]) => {
    if (command === process.execPath || command === override) calls.push([command, ...args]);
    return "cli 1.2.3";
  });
  mock.method(childProcess, "spawn", (command: string, args: string[]) => {
    calls.push([command, ...args]);
    return new FakeChild();
  });
  syncBuiltinESMExports();
  const manager = new AcpManager();
  managers.push(manager);
  detectInstalledAgents();
  manager.spawn("codex");
  process.env.CLI_CODEX_BIN = override;
  detectInstalledAgents();
  manager.spawn("codex");
  assert.deepEqual(calls, [
    [process.execPath, managed.entry, "--version"],
    [process.execPath, managed.entry, "--quiet"],
    [override, "--version"],
    [override, "--quiet"],
  ]);
});

test("only the ACP session with an HTTP MCP server requests a separate agy process", () => {
  const calls: string[][] = [];
  const stop = new Error("stop before starting the worker");
  mock.method(childProcess, "spawn", (_command: string, args: string[]) => {
    calls.push([...args]);
    throw stop;
  });
  syncBuiltinESMExports();
  const manager = new AcpManager();
  managers.push(manager);
  assert.throws(
    () =>
      manager.spawn(
        "agy",
        {},
        { httpMcpServers: [{ name: "fixture", url: "http://127.0.0.1:12345/mcp", headers: [] }] }
      ),
    stop
  );
  assert.throws(() => manager.spawn("agy"), stop);
  assert.ok(!calls[1].includes("--process-per-session"));
  assert.deepEqual(calls[0], [...calls[1], "--process-per-session"]);
});

test("ACP detection invalidates its inventory when a managed runtime is activated", () => {
  const calls: string[] = [];
  mock.method(childProcess, "execFileSync", ((command: string) => {
    calls.push(command);
    return "cli 1.2.3";
  }) as typeof childProcess.execFileSync);
  syncBuiltinESMExports();
  const old = activate("codex", "1.2.3");
  assert.ok(detectInstalledAgents().some((agent) => agent.id === "codex" && agent.installed));
  const oldCount = calls.length;
  detectInstalledAgents();
  assert.equal(calls.length, oldCount, "unchanged managed pointers reuse the inventory");
  const next = activate("codex", "1.2.4");
  detectInstalledAgents();
  assert.ok(calls.length > oldCount, "activation invalidates the cached detection");
  if (process.platform !== "win32") {
    assert.ok(calls.includes(old.command));
    assert.ok(calls.includes(next.command));
  }
});

test("Qoder's executable cache key changes with activation and preserves the explicit override", () => {
  const old = activate("qoder", "1.2.3");
  assert.equal(getQoderCliCommand(), old.command);
  const next = activate("qoder", "1.2.4");
  assert.equal(getQoderCliCommand(), next.command);
  process.env.CLI_QODER_BIN = "/operator/qoder";
  assert.equal(getQoderCliCommand(), "/operator/qoder");
});

test("Qoder cached resolution immediately observes an activated replacement", async () => {
  let probes = 0;
  mock.method(childProcess, "spawn", (() => {
    probes += 1;
    const child = new FakeChild();
    queueMicrotask(() => {
      child.stdout.write("qoder 1.2.3\n");
      child.emit("close", 0);
    });
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  const old = activate("qoder", "1.2.3");
  const first = await resolveQoderCliInvocation();
  const firstProbes = probes;
  assert.equal(first.command, process.platform === "win32" ? process.execPath : old.command);
  assert.deepEqual(await resolveQoderCliInvocation(), first);
  assert.equal(probes, firstProbes, "cached resolution avoids another health probe");
  const next = activate("qoder", "1.2.4");
  const second = await resolveQoderCliInvocation();
  assert.equal(second.command, process.platform === "win32" ? process.execPath : next.command);
  assert.ok(probes > firstProbes, "the new pointer cannot reuse an old executable cache");
  if (process.platform === "win32") assert.deepEqual(second.argsPrefix, [next.entry]);
});

test("Qoder keeps the verified entry if activation changes during the version probe", async () => {
  mock.method(os, "platform", () => "win32");
  const installed = activate("qoder", "1.2.3", "win32");
  const invocation = await resolveQoderCliInvocation(null, {
    getStatus: async () => {
      activate("qoder", "1.2.4", "win32");
      return {
        installed: true,
        runnable: true,
        command: "qodercli",
        commandPath: installed.command,
        version: "1.2.3",
        reason: null,
        runtimeMode: "auto",
        requiresBinary: true,
        managed: true,
      };
    },
  });
  assert.deepEqual(invocation, {
    command: process.execPath,
    argsPrefix: [installed.entry],
    useShell: false,
  });
});

test("Qoder Windows invocation uses the verified entry and preserves explicit per-call commands", async () => {
  mock.method(os, "platform", () => "win32");
  const installed = activate("qoder", "1.2.3", "win32");
  const invocation = await resolveQoderCliInvocation(installed.command);
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.argsPrefix, [installed.entry]);
  assert.equal(invocation.useShell, false);
  const explicit = await resolveQoderCliInvocation("/operator/qoder", {
    getStatus: async () => {
      throw new Error("explicit selections must not be replaced by discovery");
    },
  });
  assert.equal(explicit.command, "/operator/qoder");
});

test("Qoder ACP routes new sessions to an activated runtime without interrupting active turns", async () => {
  const launches: Array<{ command: string; args: string[] }> = [];
  let releaseFirst = () => {};
  let markFirstStarted = () => {};
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  mock.method(childProcess, "spawn", ((command: string, args: string[]) => {
    const child = new FakeChild();
    if (args.includes("--version")) {
      queueMicrotask(() => {
        child.stdout.write("qoder 1.2.3\n");
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    }
    launches.push({ command, args });
    const send = (value: Record<string, unknown>) =>
      child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
    let sessionCounter = 0;
    child.stdin.on("data", (chunk: Buffer) => {
      const message = JSON.parse(chunk.toString()) as {
        id: number;
        method: string;
        params: { sessionId?: string; prompt?: Array<{ text: string }> };
      };
      if (message.method === "session/new") {
        send({ id: message.id, result: { sessionId: `s${++sessionCounter}` } });
      } else if (message.method === "session/prompt") {
        const reply = () => {
          send({
            method: "session/update",
            params: {
              sessionId: message.params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "completed" },
              },
            },
          });
          send({ id: message.id, result: { stopReason: "end_turn" } });
        };
        if (message.params.prompt?.[0].text === "hold") {
          releaseFirst = reply;
          markFirstStarted();
        } else reply();
      } else send({ id: message.id, result: { protocolVersion: 1 } });
    });
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);
  syncBuiltinESMExports();
  const old = activate("qoder", "1.2.3");
  const options = { token: "test-only", configDir: dataDir, cwd: dataDir, timeoutMs: 5000 };
  const first = runQoderAcpPrompt({ ...options, prompt: "hold" });
  let startupTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      firstStarted,
      first.then(() => {
        throw new Error("First ACP turn ended before it received the startup prompt");
      }),
      new Promise<never>((_resolve, reject) => {
        startupTimeout = setTimeout(() => reject(new Error("First ACP turn did not start")), 5000);
      }),
    ]);
    const next = activate("qoder", "1.2.4");
    const second = await runQoderAcpPrompt({ ...options, prompt: "next" });
    assert.equal(second.ok, true);
    assert.equal(launches.length, 2, "the new session must not reuse the old process");
    assert.equal(getQoderAcpProcessCount(), 2, "the active old process remains available");
    assert.deepEqual(
      launches.map((launch) => (process.platform === "win32" ? launch.args[0] : launch.command)),
      process.platform === "win32" ? [old.entry, next.entry] : [old.command, next.command]
    );
  } finally {
    clearTimeout(startupTimeout);
    releaseFirst();
  }
  assert.equal((await first).ok, true, "activation preserves the in-flight turn");
});
