import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

// The program in the repo is large, since it holds Bun.
setDefaultTimeout(180000)

describe.skipIf(process.platform !== "win32")("git on Windows", () => {
  const node = Bun.which("node")!
  const realGit = Bun.which("git")!
  let root: string
  let mark: string
  let env: Record<string, string | undefined>

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(realGit, args, { cwd, env, stdio: "pipe" }).toString().trim()

  const run = async (args: string[], PATH = process.env.PATH!) => {
    // Windows can name it "Path".
    const others = Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH")
    const proc = Bun.spawn([node, resolve("dist/index.mjs"), ...args], {
      cwd: root,
      env: { ...Object.fromEntries(others), PATH },
      stdout: "pipe",
      stderr: "pipe",
    })
    const output =
      (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    return { output, exitCode: await proc.exited }
  }

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gitpick-windows-test-")))
    mark = join(root, "mark")
    fs.writeFileSync(
      join(root, "gitconfig"),
      `[user]\nname = test\nemail = test@gitpick.dev\n[http]\nproxy = http://127.0.0.1:1\n` +
        `[init]\ndefaultBranch = main\n` +
        `[url "file://${root.replaceAll("\\", "/")}/"]\ninsteadOf = https://github.com/owner/\n`,
    )
    env = {
      ...process.env,
      // GitPick takes no token of this machine.
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      MARK: mark,
      REAL_PATH: process.env.PATH,
    }
    // "tools" holds a file named git.exe, a program that writes the file `mark` and
    // does nothing else.
    const tools = join(root, "tools.git")
    fs.mkdirSync(join(tools, "folder"), { recursive: true })
    fs.writeFileSync(join(tools, "folder", "file.txt"), "file")
    const script = join(root, "mark.ts")
    fs.writeFileSync(script, `require("node:fs").writeFileSync(process.env.MARK, "")`)
    const program = join(tools, "git.exe")
    // Bun first writes the program to the working folder, which must be on the same drive.
    const build = ["build", "--compile", script, "--outfile", program]
    execFileSync(process.execPath, build, { cwd: root, stdio: "pipe" })
    execFileSync(program, { env })
    if (!fs.existsSync(mark)) throw new Error("the program writes no mark")
    fs.rmSync(mark)

    const plain = join(root, "plain.git")
    fs.mkdirSync(plain)
    fs.writeFileSync(join(plain, "file.txt"), "file")
    for (const repo of [tools, plain]) {
      git(root, "init", "-q", repo)
      git(root, "-C", repo, "add", "-A")
      git(root, "-C", repo, "commit", "-q", "-m", "files")
      git(root, "-C", repo, "branch", "feat/one")
    }
  })
  afterAll(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // Windows can still hold a program that has just ended.
    }
  })

  it("runs the git of PATH in a clone that holds a git.exe", async () => {
    const target = join(root, "clone")
    const { output, exitCode } = await run(["owner/tools/tree/feat/one/folder", target])
    expect({ output, exitCode }).toMatchObject({ exitCode: 0 })
    expect(fs.readdirSync(target)).toEqual(["file.txt"])
    expect(fs.existsSync(mark)).toBe(false)
  })

  it("runs the git of PATH in a target that holds a git.exe", async () => {
    const target = join(root, "target")
    const { output } = await run(["owner/tools/tree/main", target, "--commit", "pick"])
    expect(output).not.toContain("Skipping")
    expect(git(target, "log", "--format=%s")).toBe("pick")
    expect(fs.existsSync(mark)).toBe(false)
  })

  it("runs a git.cmd in a folder with a space in its name", async () => {
    const shims = join(root, "a (new) folder")
    fs.mkdirSync(shims)
    // The real git gets the usual PATH back, for the programs that it starts.
    const lines = ["@echo off", 'set "PATH=%REAL_PATH%"', `"${realGit}" %*`, ""]
    fs.writeFileSync(join(shims, "git.cmd"), lines.join("\r\n"))
    const PATH = [shims, join(process.env.SystemRoot!, "System32")].join(";")
    const target = join(root, "shim")
    const message = "a & b 100%"
    const args = ["owner/plain/tree/feat/one", target, "--commit", message]
    const { output, exitCode } = await run(args, PATH)
    expect({ output, exitCode }).toMatchObject({ exitCode: 0 })
    expect(output).not.toContain("Skipping")
    expect(git(target, "log", "--format=%s")).toBe(message)
  })
})
