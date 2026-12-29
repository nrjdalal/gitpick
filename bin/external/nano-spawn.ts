// Trimmed from nano-spawn by Sindre Sorhus (https://github.com/sindresorhus/nano-spawn)
import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process"
import { once } from "node:events"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"

import { findProgram } from "@/utils/find-program"

class SubprocessError extends Error {
  name = "SubprocessError"
  stdout = ""
  stderr = ""
  exitCode?: number
}

const escapeFile = (file: string) => file.replaceAll(/([()\][%!^"`<>&|;, *?])/g, "^$1")
const escapeArgument = (arg: string) =>
  escapeFile(escapeFile(`"${arg.replaceAll(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`))

// The user part of an address (`https://<user>@<host>/`) can be a token, so the
// command text of an error leaves it out.
const withoutUser = (part: string) => part.replace(/:\/\/[^]*?@(?=[\w-]+\.[\w.-]+\/)/, "://")

const getCommandPart = (part: string) =>
  /[^\w./-]/.test(part) ? `'${part.replaceAll("'", "'\\''")}'` : part

// Live child processes, so a signal handler can terminate them on cleanup.
export const activeChildren = new Set<ChildProcess>()

export default async function spawn(
  file: string,
  args: string[] = [],
  options: Record<string, any> = {},
): Promise<{ stdout: string; stderr: string }> {
  const {
    stdin,
    stdout: stdoutOpt,
    stderr: stderrOpt,
    stdio,
    cwd: cwdOpt = ".",
    env: envOpt,
    ...rest
  } = options
  const cwd = cwdOpt instanceof URL ? fileURLToPath(cwdOpt) : path.resolve(cwdOpt)
  const env = envOpt ? { ...process.env, ...envOpt } : undefined
  const resolvedStdio = stdio ?? [stdin, stdoutOpt, stderrOpt]

  const command = [file, ...args]
    .map((part) => getCommandPart(withoutUser(stripVTControlCharacters(part))))
    .join(" ")

  if (["node", "node.exe"].includes(file.toLowerCase())) {
    file = process.execPath
    args = [...process.execArgv.filter((flag) => !flag.startsWith("--inspect")), ...args]
  }

  let spawnOpts: SpawnOptions = { ...rest, stdio: resolvedStdio, env, cwd }

  const found = await findProgram(file, process.env.PATH ?? "", process.platform)
  if (!found) throw new SubprocessError(`Could not find ${file} in PATH`)
  file = found

  // Node starts a script of Windows through cmd.exe alone. The variable keeps cmd.exe
  // from looking in the working folder for the programs that the script starts.
  if (process.platform === "win32" && /\.(bat|cmd)$/i.test(file)) {
    args = args.map((arg) => escapeArgument(arg))
    file = `"${file}"`
    const shellEnv = { ...(env ?? process.env), NoDefaultCurrentDirectoryInExePath: "1" }
    spawnOpts = { ...spawnOpts, shell: true, env: shellEnv }
  }

  if (spawnOpts.shell && args.length > 0) {
    file = [file, ...args].join(" ")
    args = []
  }

  const instance = nodeSpawn(file, args, spawnOpts)

  // Track the live child so a SIGINT/SIGTERM handler can kill it before removing
  // temp dirs - otherwise a direct signal to only this process (not the whole
  // group) orphans the child, which keeps writing into a just-deleted temp dir.
  activeChildren.add(instance)
  const untrack = () => activeChildren.delete(instance)
  instance.once("close", untrack)
  instance.once("exit", untrack)

  let stdoutData = ""
  let stderrData = ""
  if (instance.stdout) {
    instance.stdout.setEncoding("utf8")
    instance.stdout.on("data", (chunk: string) => (stdoutData += chunk))
  }
  if (instance.stderr) {
    instance.stderr.setEncoding("utf8")
    instance.stderr.on("data", (chunk: string) => (stderrData += chunk))
  }

  instance.once("error", () => {})

  try {
    await once(instance, "spawn")
  } catch {
    // The error of Node holds every argument, so it is not passed on as the cause.
    throw Object.assign(new SubprocessError(`Command failed: ${command}`), {
      stdout: stdoutData,
      stderr: stderrData,
    })
  }

  await once(instance, "close")

  const trimOutput = (s: string) =>
    s.at(-1) === "\n" ? s.slice(0, s.at(-2) === "\r" ? -2 : -1) : s

  if (instance.exitCode && instance.exitCode > 0) {
    throw Object.assign(
      new SubprocessError(`Command failed with exit code ${instance.exitCode}: ${command}`),
      {
        stdout: trimOutput(stdoutData),
        stderr: trimOutput(stderrData),
        exitCode: instance.exitCode,
      },
    )
  }

  if (instance.signalCode) {
    throw Object.assign(
      new SubprocessError(`Command was terminated with ${instance.signalCode}: ${command}`),
      { stdout: trimOutput(stdoutData), stderr: trimOutput(stderrData) },
    )
  }

  return { stdout: trimOutput(stdoutData), stderr: trimOutput(stderrData) }
}
