import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"

const CLI = ["node", resolve("dist/index.mjs")]
const POSIX = process.platform !== "win32"

// git and the terminal take their time on some systems.
setDefaultTimeout(60000)

let root: string
let dir: string
let env: Record<string, string | undefined>
let count = 0

const write = (at: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(at, file)), { recursive: true })
    fs.writeFileSync(join(at, file), text)
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, stdio: "pipe" }).toString().trim()

const run = async (cwd: string, args: string[], extra: Record<string, string> = {}) => {
  const proc = Bun.spawn([...CLI, ...args], {
    cwd,
    env: { ...env, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  })
  const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
  return { output, exitCode: await proc.exited }
}

const program = (at: string, text: string) => {
  fs.mkdirSync(dirname(at), { recursive: true })
  fs.writeFileSync(at, `#!/bin/sh\n${text}\n`, { mode: 0o755 })
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gitpick-git-test-")))
  if (!POSIX) return
  write(root, {
    gitconfig:
      `[user]\nname = test\nemail = test@gitpick.dev\n[http]\nproxy = http://127.0.0.1:1\n` +
      `[init]\ndefaultBranch = main\n` +
      `[url "file://${root}/host/"]\ninsteadOf = https://github.com/\n`,
  })
  env = {
    ...process.env,
    // GitPick takes no token of this machine.
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  }
  const repo = join(root, "host", "owner", "repo.git")
  const ignore = ".env\nnew.txt\n"
  write(repo, { "file.txt": "new", "folder/.gitignore": ignore, "folder/new.txt": "new" })
  write(repo, { "folder/*": "new", "folder/:!new.txt": "new" })
  git(repo, "init", "-q")
  git(repo, "add", "--force", "--all")
  git(repo, "commit", "-q", "-m", "files")
  // The tag hides the branch, so GitPick asks the host for its branches.
  git(repo, "tag", "feat")
  git(repo, "branch", "feat/one")
})
beforeEach(() => {
  dir = join(root, `case-${count++}`)
  fs.mkdirSync(dir)
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// Every command in these settings writes the file `mark`, and does nothing else.
describe.skipIf(!POSIX)("git takes no settings from the files of a folder", () => {
  const settings = () => {
    program(join(dir, "mark.sh"), `touch ${dir}/mark\nexit 1`)
    return (
      `[core]\nrepositoryformatversion = 0\nbare = false\nworktree = ${dir}/folder\n` +
      `fsmonitor = ${dir}/mark.sh\nhooksPath = ${dir}/hooks\n` +
      `[protocol "ext"]\nallow = always\n` +
      `[url "ext::${dir}/mark.sh "]\ninsteadOf = https://github.com/owner/\n`
    )
  }
  const files = () => ({
    HEAD: "ref: refs/heads/main\n",
    config: settings(),
    "file.txt": "file",
    "info/exclude": "file.txt\n",
  })
  // A folder whose files are named as git names its own.
  const makeFolder = () => {
    write(join(dir, "folder"), files())
    program(join(dir, "hooks", "pre-commit"), `touch ${dir}/mark`)
    for (const name of ["objects", "refs"]) fs.mkdirSync(join(dir, "folder", name))
    return join(dir, "folder")
  }
  const marked = () => fs.existsSync(join(dir, "mark"))

  const pickAll = async (from: string, target: string) => {
    let screen = ""
    const proc = Bun.spawn([...CLI, from, target, "-i"], {
      cwd: dir,
      env: { ...env, TERM: "xterm-256color" },
      terminal: {
        cols: 200,
        rows: 60,
        data: (_terminal, data) => {
          screen += new TextDecoder().decode(data)
        },
      },
    })
    let drawn = 0
    for (const key of ".c") {
      while (!screen.slice(drawn).includes("q:quit") && proc.exitCode === null) await Bun.sleep(20)
      drawn = screen.length
      proc.terminal!.write(key)
    }
    return proc.exited
  }

  it("with --interactive on the folder", async () => {
    const folder = makeFolder()
    const target = join(dir, "target")
    expect(await pickAll(folder, target)).toBe(0)
    expect(marked()).toBe(false)
    for (const [name, text] of Object.entries(files()))
      expect(fs.readFileSync(join(target, name), "utf8")).toBe(text)
  })

  it("with --interactive on a repo whose own settings start a program", async () => {
    const folder = join(dir, "folder")
    write(folder, { ".gitignore": "ignored.txt\n", "file.txt": "file", "ignored.txt": "ignored" })
    git(folder, "init", "-q")
    write(dir, { "folder/.git/config": settings() })
    const target = join(dir, "target")
    expect(await pickAll(folder, target)).toBe(0)
    expect(marked()).toBe(false)
    expect(fs.readdirSync(target).sort()).toEqual([".gitignore", "file.txt"])
  })

  it.each(["owner/repo", "owner/repo/tree/feat/one/folder"])(
    "when it picks %s from inside the folder",
    async (from) => {
      const target = join(dir, "target")
      const { output, exitCode } = await run(makeFolder(), [from, target])
      expect({ output, exitCode }).toMatchObject({ exitCode: 0 })
      expect(marked()).toBe(false)
      expect(fs.readdirSync(target)).toContain(from === "owner/repo" ? "file.txt" : "new.txt")
    },
  )

  it("with --commit into the folder", async () => {
    const folder = makeFolder()
    fs.mkdirSync(join(folder, ".git"))
    const { output } = await run(dir, ["owner/repo", folder, "-o", "--commit", "pick"])
    expect(marked()).toBe(false)
    expect(output).toContain("Skipping commit")
  })
})

describe.skipIf(!POSIX)("--commit takes each name as it is written", () => {
  const older = { ".gitignore": ".env\n", ".env": "old", "other.txt": "old" }
  const committed = (at: string) =>
    git(at, "ls-tree", "-r", "-z", "--name-only", "HEAD").split("\0")

  it.each(["with git as it is", "with a git that takes no list of names"])(
    "for a folder, %s",
    async (kind) => {
      const target = join(dir, "target")
      write(target, older)
      let PATH = process.env.PATH!
      if (kind !== "with git as it is") {
        const real = Bun.which("git")
        program(
          join(dir, "bin", "git"),
          `case "$*" in *--pathspec-from-file*) exit 129 ;; esac\nexec ${real} "$@"`,
        )
        PATH = join(dir, "bin") + delimiter + PATH
      }
      const from = "owner/repo/tree/main/folder"
      const { output } = await run(dir, [from, target, "-o", "--commit", "pick"], { PATH })
      expect(output).not.toContain("Skipping")
      expect(committed(target).filter(Boolean).sort()).toEqual([
        "*",
        ".gitignore",
        ":!new.txt",
        "new.txt",
      ])
    },
  )

  it("for one file", async () => {
    const target = join(dir, "target")
    write(target, older)
    const from = "owner/repo/blob/main/file.txt"
    const { output } = await run(dir, [from, join(target, "*.txt"), "--commit", "pick"])
    expect(output).not.toContain("Skipping")
    expect(committed(target).filter(Boolean)).toEqual(["*.txt"])
  })
})
