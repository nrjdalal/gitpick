import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { LINKS_AS_FILES } from "../bin/utils/clone-links"
import { getDefaultBranch } from "../bin/utils/get-default-branch"
import { NO_BARE_REPO } from "../bin/utils/no-bare-repo"
import { cloneShallowOrFull, reanchorIfPathMissing } from "../bin/utils/resolve-ref"

const CLI = ["node", resolve("dist/index.mjs")]
const POSIX = process.platform !== "win32"
const TOKEN = "made-up-token"
const address = (name: string) => `https://${TOKEN}=@github.com/owner/${name}.git`

// git and the terminal take their time on some systems.
setDefaultTimeout(60000)

let root: string
let tmp: string
let count = 0
const target = () => join(root, "picks", String(count++))
const old = { ...process.env }

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" })

const makeRepo = (name: string) => {
  const dir = join(root, `${name}.git`)
  fs.mkdirSync(join(dir, "folder"), { recursive: true })
  fs.writeFileSync(join(dir, "folder", "file.txt"), name)
  git(dir, "init", "-q", "-b", "main")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "files")
  return dir
}

// Every file under `dir` that holds the token.
const holders = (dir: string) => {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  expect(files.length).toBeGreaterThan(0)
  return files
    .filter((f) => f.isFile() && fs.readFileSync(join(f.parentPath, f.name)).includes(TOKEN))
    .map((f) => join(f.parentPath, f.name).slice(dir.length + 1))
}

// The calls that GitPick itself made and that can use the network (a checkout, for
// the files of Git LFS), by the log that git writes: the
// subcommand, what came before it, and the address.
const given = () => {
  const events = fs.readFileSync(join(root, "trace"), "utf8").trim().split("\n")
  fs.rmSync(join(root, "trace"))
  return events
    .map((line) => JSON.parse(line))
    .filter((e) => e.event === "start" && !e.sid.includes("/"))
    .map((e) => e.argv.slice(1))
    .flatMap((argv: string[]) => {
      const at = argv.findIndex((a) => ["checkout", "clone", "ls-remote"].includes(a))
      const address = argv.filter((a) => a.startsWith("https://"))
      return at < 0 ? [] : [[argv[at], ...argv.slice(0, at), ...address]]
    })
}
const call = (name: string) => [
  name,
  ...(name === "ls-remote" ? NO_BARE_REPO : []),
  "-c",
  `url.https://${TOKEN}%3D@github.com/owner/.insteadOf=https://github.com/owner/`,
  ...(POSIX || name === "ls-remote" ? [] : LINKS_AS_FILES),
  "https://github.com/owner/repo.git",
]

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gitpick-token-test-")))
  tmp = join(root, "tmp")
  fs.mkdirSync(tmp)
  // git takes the longest rule, so these repos stand in for the host, and no
  // address, with a token or without one, leaves this machine. The proxy does not
  // exist, so git reaches no other address.
  const rules = ["repo", "sub", "none"].map(
    (name) =>
      `[url "file://${root.replaceAll("\\", "/")}/${name}"]\n` +
      `insteadOf = https://github.com/owner/${name}\n` +
      `insteadOf = https://${TOKEN}=@github.com/owner/${name}\n`,
  )
  fs.writeFileSync(
    join(root, "gitconfig"),
    `[user]\nname = test\nemail = test@gitpick.dev\n[protocol "file"]\nallow = always\n` +
      `[http]\nproxy = http://127.0.0.1:1\n${rules.join("")}`,
  )
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_TRACE2_EVENT: join(root, "trace"),
    GIT_TRACE2_REDACT: "0",
    TMPDIR: tmp,
  })
  makeRepo("sub")
  const repo = makeRepo("repo")
  git(repo, "tag", "v")
  fs.writeFileSync(join(repo, ".gitmodules"), '[submodule "sub"]\npath = sub\nurl = ../sub.git\n')
  const sha = git(join(root, "sub.git"), "rev-parse", "HEAD").toString().trim()
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${sha},sub`)
  git(repo, "add", ".gitmodules")
  git(repo, "commit", "-q", "-m", "submodule")
  git(repo, "branch", "v/next")
})

afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
  Object.assign(process.env, old)
  fs.rmSync(root, { recursive: true, force: true })
})

describe("no file of a clone holds the token", () => {
  it.each([
    ["shallow", { branch: "main", path: "folder" }, 1],
    ["full", { branch: "none", path: "", refSegments: ["main", "folder"] }, 2],
  ])("after a %s clone with submodules", async (strategy, config, clones) => {
    const dir = target()
    fs.rmSync(join(root, "trace"), { force: true })
    expect(await cloneShallowOrFull(address("repo"), dir, config, true)).toBe(strategy as "full")
    const calls = given()
    expect(fs.readFileSync(join(dir, "sub", "folder", "file.txt"), "utf8")).toBe("sub")
    expect(holders(dir)).toEqual([])
    const url = git(dir, "config", "--local", "remote.origin.url").toString().trim()
    expect(url).toBe("https://github.com/owner/repo.git")
    expect(calls).toEqual([
      ...Array(clones).fill(call("clone")),
      ...(strategy === "full" ? [call("checkout").slice(0, -1)] : []),
    ])
  })

  it("after a clone that moves from a tag to the longer branch", async () => {
    const dir = target()
    const config = { branch: "v", path: "next", refSegments: ["v", "next"] }
    fs.rmSync(join(root, "trace"), { force: true })
    await cloneShallowOrFull(address("repo"), dir, config)
    expect(await reanchorIfPathMissing(address("repo"), dir, config, false, "shallow")).toBe(
      "shallow",
    )
    expect(config.branch).toBe("v/next")
    expect(given()).toEqual(["clone", "ls-remote", "clone"].map(call))
    expect(holders(dir)).toEqual([])
  })
})

it("finds the default branch of an address with a token", async () => {
  fs.rmSync(join(root, "trace"), { force: true })
  expect(await getDefaultBranch(address("repo"))).toBe("main")
  expect(given()).toEqual([call("ls-remote")])
})

describe("the output of a pick that fails", () => {
  it.each(["owner/none", "owner/none/tree/main/folder"])("holds no token for %s", async (at) => {
    fs.rmSync(join(root, "trace"), { force: true })
    const proc = Bun.spawn([...CLI, `https://${TOKEN}=@github.com/${at}`, target()], {
      // Without this, Bun gives the environment that the tests started with.
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const output =
      (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    expect(await proc.exited).toBe(1)
    expect(output).toContain("Command failed")
    // git went to a folder of this machine, and not to the host.
    const log = fs.readFileSync(join(root, "trace"), "utf8")
    expect(log).toContain("upload-pack")
    expect(log).not.toContain("remote-https")
    expect(output).not.toContain(TOKEN)
  })

  // The stand-in for git makes the first clone, and refuses every later one as git
  // does when the host no longer takes the token.
  it.skipIf(!POSIX)("holds no token for a later --watch sync", async () => {
    const bin = join(root, "bin")
    const refuse = `echo "fatal: could not read Password for 'https://${TOKEN}=@github.com'" >&2; exit 128`
    const lines = [
      "#!/bin/sh",
      `case "$*" in *clone*) if [ -e '${bin}/one' ]; then ${refuse}; fi; touch '${bin}/one' ;; esac`,
      `exec '${Bun.which("git")}' "$@"`,
    ]
    fs.mkdirSync(bin)
    fs.writeFileSync(join(bin, "git"), lines.join("\n"), { mode: 0o755 })
    const at = `https://${TOKEN}=@github.com/owner/repo/tree/main/folder`
    const to = target()
    const proc = Bun.spawn([...CLI, at, to, "--watch", "1s"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    })
    const output =
      (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
    expect(await proc.exited).toBe(1)
    expect(fs.readFileSync(join(to, "file.txt"), "utf8")).toBe("repo")
    expect(output).not.toContain(TOKEN)
    expect(Bun.stripANSI(output)).toMatch(/\nError: Command failed with exit code 128: git .*\n$/)
  })
})

describe.skipIf(!POSIX)("--interactive", () => {
  it("keeps no token in its clone, and clears the clone when it is stopped", async () => {
    let screen = ""
    const args = [`https://${TOKEN}=@github.com/owner/repo/tree/main`, target(), "-r", "-i"]
    const proc = Bun.spawn([...CLI, ...args], {
      env: { ...process.env, TERM: "xterm-256color" },
      terminal: {
        cols: 200,
        rows: 60,
        data: (_terminal, data) => {
          screen += new TextDecoder().decode(data)
        },
      },
    })
    while (!screen.includes("q:quit") && proc.exitCode === null) await Bun.sleep(10)
    expect(holders(tmp)).toEqual([])
    proc.kill()
    await proc.exited
    expect(screen).not.toContain(TOKEN)
    // Apple's git keeps a cache there.
    expect(fs.readdirSync(tmp).filter((name) => name !== "xcrun_db")).toEqual([])
  })
})
