import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { clearLinks, copyDir, createCopyContext } from "../bin/utils/copy-dir"
import { initGitRepo } from "../bin/utils/init-git-repo"

const CLI = ["node", resolve("dist/index.mjs")]
const POSIX = process.platform !== "win32"
// Where the disk can hold "a" and "A" side by side.
const LINUX = process.platform === "linux"

// git and the terminal take their time on some systems.
setDefaultTimeout(60000)

let root: string
let env: Record<string, string | undefined>
let count = 0

// With links off, as in Git for Windows, git keeps a changed link as a link.
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.symlinks=true", ...args], { cwd, env, stdio: "pipe" })

const write = (dir: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(dir, file)), { recursive: true })
    fs.writeFileSync(join(dir, file), text)
  }
}

// Every file and link under `dir`, with its text or where it leads.
const read = (dir: string) =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => !e.isDirectory())
      .map((e) => join(e.parentPath, e.name))
      .sort()
      .map((at) => [
        at.slice(dir.length + 1).replaceAll("\\", "/"),
        fs.lstatSync(at).isSymbolicLink()
          ? `-> ${fs.readlinkSync(at)}`
          : fs.readFileSync(at, "utf8"),
      ]),
  )

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gitpick-replace-test-")))
  write(root, {
    gitconfig:
      `[user]\nname = test\nemail = test@gitpick.dev\n[http]\nproxy = http://127.0.0.1:1\n` +
      `[url "file://${root.replaceAll("\\", "/")}/host/"]\ninsteadOf = https://github.com/\n`,
  })
  env = {
    ...process.env,
    // GitPick takes no token of this machine.
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  }
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// A repo whose first commit has links, and whose second has a file and folders by
// their names. The links lead to files and folders of the user.
const makeRepo = () => {
  const name = `repo-${count++}`
  const dir = join(root, "host", "owner", `${name}.git`)
  const own = join(root, "own", name)
  const kept = { "note.txt": "mine", "folder/new.txt": "mine" }
  write(own, kept)
  write(dir, { "same.txt": "same" })
  fs.symlinkSync(join(own, "note.txt"), join(dir, "file.txt"), "file")
  fs.symlinkSync(join(own, "folder"), join(dir, "folder"), "file")
  fs.mkdirSync(join(dir, "deep"))
  fs.symlinkSync(join(own, "folder"), join(dir, "deep", "folder"), "file")
  git(dir, "init", "-q", "-b", "main")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "links")
  const next = {
    "deep/folder/new.txt": "new",
    "deep/folder/two.txt": "new",
    "file.txt": "new",
    "folder/new.txt": "new",
  }
  const change = () => {
    for (const link of ["file.txt", "folder", "deep/folder"]) fs.rmSync(join(dir, link))
    write(dir, next)
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "-m", "files")
  }
  return { at: `owner/${name}`, own, kept, change, next: { ...next, "same.txt": "same" } }
}

const runIn = async (cwd: string, ...args: string[]) => {
  const proc = Bun.spawn([...CLI, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
  const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
  return { output, exitCode: await proc.exited }
}

const run = (...args: string[]) => runIn(process.cwd(), ...args)

const until = async (done: () => boolean) => {
  while (!done()) await Bun.sleep(20)
}

describe("a second pick replaces a link of the first", () => {
  it.each(["-o", "-f"])("with %s", async (flag) => {
    const { at, own, kept, change, next } = makeRepo()
    const target = join(root, "picks", at)
    await run(`${at}/tree/main`, target)
    expect(fs.lstatSync(join(target, "folder")).isSymbolicLink()).toBe(true)
    change()
    expect((await run(`${at}/tree/main`, target, flag)).exitCode).toBe(0)
    expect(read(target)).toEqual(next)
    expect(read(own)).toEqual(kept)
  })

  it("with --commit, which then takes the file as a file", async () => {
    const { at, change } = makeRepo()
    const target = join(root, "picks", at)
    const modes = () =>
      git(target, "ls-tree", "-r", "HEAD")
        .toString()
        .trim()
        .split("\n")
        .map((line) => `${line.slice(0, 6)} ${line.split("\t")[1]}`)
    await run(`${at}/tree/main`, target, "--commit", "links")
    expect(modes()).toEqual([
      "120000 deep/folder",
      "120000 file.txt",
      "120000 folder",
      "100644 same.txt",
    ])
    change()
    await run(`${at}/tree/main`, target, "-o", "--commit", "files")
    expect(modes()).toEqual([
      "100644 deep/folder/new.txt",
      "100644 deep/folder/two.txt",
      "100644 file.txt",
      "100644 folder/new.txt",
      "100644 same.txt",
    ])
  })

  it("with --commit where no link can be made, which keeps the link", async () => {
    const target = join(root, "picks", "no-links")
    write(target, { "note.txt": "note" })
    fs.symlinkSync("note.txt", join(target, "link"), "file")
    git(target, "init", "-q", "-b", "main")
    git(target, "config", "core.symlinks", "false")
    git(target, "config", "commit.gpgsign", "false")
    git(target, "config", "user.name", "test")
    git(target, "config", "user.email", "test@gitpick.dev")
    git(target, "add", "-A")
    git(target, "commit", "-q", "-m", "link")
    fs.rmSync(join(target, "link"))
    write(target, { link: "other.txt" })
    const symlink = spyOn(fs.promises, "symlink").mockRejectedValue(
      Object.assign(new Error("EPERM"), { code: "EPERM" }),
    )
    try {
      await initGitRepo(target, { commit: "next", quiet: true }, ["link"])
    } finally {
      symlink.mockRestore()
    }
    expect(git(target, "ls-tree", "HEAD", "link").toString()).toStartWith("120000 ")
    expect(git(target, "show", "HEAD:link").toString()).toBe("other.txt")
  })

  it.skipIf(!POSIX)("with --watch", async () => {
    const { at, own, kept, change, next } = makeRepo()
    const target = join(root, "picks", at)
    const proc = Bun.spawn([...CLI, `${at}/tree/main`, target, "--watch", "1s"], {
      env,
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      await until(
        () => fs.existsSync(join(target, "same.txt")) && fs.existsSync(join(target, "folder")),
      )
      change()
      const written = () => {
        const text = fs.readFileSync(join(target, "deep", "folder", "new.txt"), "utf8")
        const all = ["file.txt", "folder/new.txt"].map((f) =>
          fs.readFileSync(join(target, f), "utf8"),
        )
        return [text, ...all].every((t) => t === "new")
      }
      await until(() => {
        try {
          return written()
        } catch {
          return false
        }
      })
    } finally {
      proc.kill()
      await proc.exited
    }
    expect(read(target)).toEqual(next)
    expect(read(own)).toEqual(kept)
  })

  it.skipIf(!POSIX)("with --watch, one sync at a time", async () => {
    const { at } = makeRepo()
    const target = join(root, "picks", at)
    const bin = join(root, `bin-${count++}`)
    const log = join(bin, "log")
    // Each clone takes longer than the time between two syncs.
    const slow = `echo start >> '${log}'; sleep 1.5; '${Bun.which("git")}' "$@"; echo end >> '${log}'`
    write(bin, { log: "", git: `#!/bin/sh\ncase "$*" in *clone*) ${slow} ;; esac\n` })
    fs.chmodSync(join(bin, "git"), 0o755)
    const proc = Bun.spawn([...CLI, `${at}/tree/main`, target, "--watch", "1s"], {
      env: { ...env, PATH: `${bin}:${process.env.PATH}` },
      stdout: "ignore",
      stderr: "ignore",
    })
    const lines = () => fs.readFileSync(log, "utf8").trim().split("\n")
    try {
      await until(() => lines().filter((line) => line === "end").length === 3)
    } finally {
      proc.kill()
      await proc.exited
    }
    expect(lines().slice(0, 6)).toEqual(["start", "end", "start", "end", "start", "end"])
  })

  it("when the pick is one file", async () => {
    const { at, own, kept, change } = makeRepo()
    const target = join(root, "picks", at)
    await run(`${at}/tree/main`, target)
    change()
    await run(`${at}/blob/main/file.txt`, join(target, "file.txt"), "-o")
    expect(fs.lstatSync(join(target, "file.txt")).isFile()).toBe(true)
    expect(read(own)).toEqual(kept)
  })

  it("when a file address leads to a folder", async () => {
    const { at, own, kept, change, next } = makeRepo()
    const target = join(root, "picks", at)
    await run(`${at}/tree/main`, target)
    change()
    expect((await run(`${at}/blob/main/folder`, target, "-o")).exitCode).toBe(0)
    expect(read(join(target, "folder"))).toEqual({ "new.txt": next["folder/new.txt"] })
    expect(read(own)).toEqual(kept)
  })

  const pickInTerminal = async (
    from: string,
    target: string | null,
    keys: string,
    overwrite = true,
    cwd = process.cwd(),
    exit = overwrite ? 0 : 1,
  ) => {
    let screen = ""
    const args = [from, ...(target ? [target] : []), "-i", ...(overwrite ? ["-o"] : [])]
    const proc = Bun.spawn([...CLI, ...args], {
      cwd,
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
    for (const key of keys) {
      await until(() => screen.slice(drawn).includes("q:quit") || proc.exitCode !== null)
      drawn = screen.length
      proc.terminal!.write(key)
    }
    expect(await proc.exited).toBe(exit)
    // The terminal can still hold text when the process has ended.
    for (let seen = -1; seen !== screen.length; await Bun.sleep(50)) seen = screen.length
    return screen
  }

  it.skipIf(!POSIX).each(["a remote repo", "a local folder"])(
    "with --interactive on %s",
    async (kind) => {
      const { at, own, kept, change, next } = makeRepo()
      const target = join(root, "picks", at)
      await run(`${at}/tree/main`, target)
      change()
      const from = kind === "a remote repo" ? `${at}/tree/main` : join(root, "host", `${at}.git`)
      await pickInTerminal(from, target, ".c")
      expect(read(target)).toEqual(next)
      expect(read(own)).toEqual(kept)
    },
  )

  it.skipIf(!POSIX)("with --interactive on one file in a folder", async () => {
    const { at, own, kept, change } = makeRepo()
    const target = join(root, "picks", at)
    await run(`${at}/tree/main`, target)
    write(target, { "deep/other.txt": "other" })
    change()
    await pickInTerminal(`${at}/tree/main`, target, "jjj c")
    expect(read(join(target, "deep"))).toEqual({ "folder/new.txt": "new", "other.txt": "other" })
    expect(fs.lstatSync(join(target, "file.txt")).isSymbolicLink()).toBe(true)
    expect(read(own)).toEqual(kept)
  })

  it.skipIf(!POSIX)("with --interactive on a file address", async () => {
    const { at, own, kept, change } = makeRepo()
    const target = join(root, "picks", at)
    await run(`${at}/tree/main`, target)
    change()
    const screen = await pickInTerminal(`${at}/blob/main/file.txt`, join(target, "file.txt"), "")
    expect(screen).toContain("Copied 1 file")
    expect(fs.lstatSync(join(target, "file.txt")).isFile()).toBe(true)
    expect(fs.readFileSync(join(target, "file.txt"), "utf8")).toBe("new")
    expect(read(own)).toEqual(kept)
  })

  it.skipIf(!POSIX)("with --interactive on one link in a folder", async () => {
    const dir = join(root, `inner-${count++}`)
    write(dir, { "own/note.txt": "mine", "src/deep/file.txt": "file" })
    fs.symlinkSync("nowhere", join(dir, "src", "deep", "link"))
    fs.mkdirSync(join(dir, "out"))
    fs.symlinkSync(join(dir, "own"), join(dir, "out", "deep"))
    await pickInTerminal(join(dir, "src"), join(dir, "out"), "jjj c")
    expect(read(join(dir, "out"))).toEqual({ "deep/link": "-> nowhere" })
    expect(read(join(dir, "own"))).toEqual({ "note.txt": "mine" })
  })

  it.skipIf(!POSIX)("but not a folder of the user, with --interactive on a link", async () => {
    const dir = join(root, `folder-${count++}`)
    write(dir, { "src/file.txt": "new", "out/file.txt": "old", "out/link/note.txt": "mine" })
    fs.symlinkSync("file.txt", join(dir, "src", "link"))
    const screen = await pickInTerminal(join(dir, "src"), join(dir, "out"), ".c")
    expect(screen).toContain("Warning: failed to copy symlink link: a folder has its name")
    expect(screen).toContain("Copied 1 file")
    expect(read(join(dir, "out"))).toEqual({ "file.txt": "new", "link/note.txt": "mine" })
  })

  it.skipIf(!POSIX).each(["a remote repo", "a local folder"])(
    "but nothing with --interactive on %s, without -o",
    async (kind) => {
      const { at } = makeRepo()
      const target = join(root, "picks", at)
      const older = { "file.txt": "old", "folder/old.txt": "old" }
      write(target, older)
      const from = kind === "a remote repo" ? `${at}/tree/main` : join(root, "host", `${at}.git`)
      expect(await pickInTerminal(from, target, ".c", false)).toContain("is not empty")
      expect(read(target)).toEqual(older)
    },
  )

  // With no target typed, or a file address, GitPick names the folder itself.
  const chosen = [
    ["a folder", "/tree/main/folder"],
    ["a repo", ""],
    ["a repo with --interactive", ""],
    ["a file address with --interactive", "/blob/main/folder"],
  ].filter(([kind]) => POSIX || !kind.endsWith("--interactive"))
  it.each(chosen)("at the name that GitPick chose for %s", async (kind, rest) => {
    const { at, own, kept, change, next } = makeRepo()
    const cwd = join(root, "cwd", at)
    const name = rest ? "folder" : at.split("/")[1]
    fs.mkdirSync(cwd, { recursive: true })
    fs.symlinkSync(join(own, "folder"), join(cwd, name), "dir")
    change()
    if (kind.endsWith("--interactive")) await pickInTerminal(at + rest, null, ".c", true, cwd)
    else await runIn(cwd, at + rest, "-o")
    const picked = rest ? { "new.txt": "new" } : next
    expect(read(join(cwd, name))).toEqual(picked)
    expect(fs.lstatSync(join(cwd, name)).isDirectory()).toBe(true)
    expect(read(own)).toEqual(kept)
  })

  it("but not a folder that the user typed", async () => {
    const { at, own, change } = makeRepo()
    const cwd = join(root, "cwd", at)
    fs.mkdirSync(cwd, { recursive: true })
    fs.symlinkSync(join(own, "folder"), join(cwd, "folder"), "dir")
    change()
    for (const from of ["tree/main/folder", "blob/main/file.txt"])
      await runIn(cwd, `${at}/${from}`, "folder", "-o")
    expect(fs.lstatSync(join(cwd, "folder")).isSymbolicLink()).toBe(true)
    expect(read(join(own, "folder"))).toEqual({ "file.txt": "new", "new.txt": "new" })
  })

  it.skipIf(!POSIX)("but not the target folder itself, with --interactive", async () => {
    const dir = join(root, `linked-${count++}`)
    write(dir, { "src/file.txt": "file", "real/other.txt": "other" })
    fs.symlinkSync("file.txt", join(dir, "src", "a-link"))
    fs.symlinkSync("real", join(dir, "target"))
    const screen = await pickInTerminal(join(dir, "src"), join(dir, "target"), ".c")
    expect(screen).toContain("Copied 2 files")
    expect(screen).not.toContain("Warning")
    expect(fs.readlinkSync(join(dir, "target"))).toBe("real")
    const picked = { "a-link": "-> file.txt", "file.txt": "file", "other.txt": "other" }
    expect(read(join(dir, "real"))).toEqual(picked)
  })

  it.skipIf(!POSIX).each([
    ["a link to the source", ".", ".", "Source and target directories are the same"],
    ["a link to a folder in it", "folder", ".", "Target directory is inside the source directory"],
    ["a new folder in such a link", ".", "a/b", "Target directory is inside the source directory"],
  ])("but nothing with --interactive into %s", async (_, to, at, message) => {
    const dir = join(root, `itself-${count++}`)
    const src = join(dir, "src")
    write(src, { "folder/file.txt": "file", "folder/folder/file.txt": "file" })
    for (const link of ["link", "folder/link", "folder/folder/link"])
      fs.symlinkSync("file.txt", join(src, link))
    const before = read(src)
    fs.symlinkSync(join(src, to), join(dir, "target"))
    const args = [src, join(dir, "target", at), ".c", true, dir, 1] as const
    expect(await pickInTerminal(...args)).toContain(message)
    expect(read(src)).toEqual(before)
  })

  it("but follows the target folder itself, and keeps the user's other files", async () => {
    const { at, change, next } = makeRepo()
    const target = join(root, "picks", at)
    const real = join(root, "real", at)
    write(real, { "other.txt": "other", "folder/other.txt": "other" })
    fs.mkdirSync(dirname(target), { recursive: true })
    fs.symlinkSync(real, target, "dir")
    change()
    await run(`${at}/tree/main`, target, "-o")
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true)
    expect(read(real)).toEqual({
      ...next,
      "folder/other.txt": "other",
      "other.txt": "other",
    })
  })
})

it("clearLinks takes a path with / on every system", async () => {
  const dir = join(root, `clear-${count++}`)
  write(dir, { "own/new.txt": "mine", "out/deep/other.txt": "other" })
  fs.symlinkSync(join(dir, "own"), join(dir, "out", "deep", "folder"), "file")
  await clearLinks(join(dir, "out"), "deep/folder/new.txt")
  expect(fs.readdirSync(join(dir, "out", "deep"))).toEqual(["other.txt"])
  expect(fs.readFileSync(join(dir, "own", "new.txt"), "utf8")).toBe("mine")
})

it.skipIf(!POSIX)(
  "copyDir keeps every file and link when the target is the source by another path",
  async () => {
    const dir = join(root, `same-${count++}`)
    const src = join(dir, "src")
    write(src, { "file.txt": "file", "folder/file.txt": "file" })
    fs.symlinkSync("file.txt", join(src, "link"))
    fs.symlinkSync("../file.txt", join(src, "folder/link"))
    fs.symlinkSync("nowhere", join(src, "folder/broken"))
    const before = read(src)
    fs.symlinkSync(src, join(dir, "out"))
    const files = await copyDir(src, join(dir, "out"))
    expect(read(src)).toEqual(before)
    expect(files.toSorted()).toEqual(Object.keys(before).toSorted())
  },
)

describe.skipIf(!POSIX).each([
  ["GitPick's own folder", true],
  ["any other folder", false],
])("copyDir and links, from %s", (_, ownSrc) => {
  const copy = (src: string, dest: string) =>
    copyDir(src, dest, { ...createCopyContext(src), ownSrc })

  it("replaces an older file, folder or link by the name of a link", async () => {
    const dir = join(root, `older-${count++}`)
    write(dir, { "src/text.txt": "text", "out/a": "old", "out/b/old.txt": "old" })
    fs.symlinkSync("old", join(dir, "out", "c"))
    for (const name of ["a", "b", "c"]) fs.symlinkSync("text.txt", join(dir, "src", name))
    const files = await copy(join(dir, "src"), join(dir, "out"))
    expect(files.sort()).toEqual(["a", "b", "c", "text.txt"])
    const link = "-> text.txt"
    expect(read(join(dir, "out"))).toEqual({ a: link, b: link, c: link, "text.txt": "text" })
  })

  // A disk that does not tell letter case apart, for the paths under `out`.
  const withoutCase = async <T>(out: string, work: () => Promise<T>) => {
    const fold = (at: any) =>
      String(at).startsWith(out) ? out + String(at).slice(out.length).toLowerCase() : at
    const calls = (["copyFile", "lstat", "mkdir", "readdir", "rm", "symlink"] as const).map(
      (name) => {
        const real = fs.promises[name] as (...args: any[]) => any
        return spyOn(fs.promises, name).mockImplementation(((...args: any[]) =>
          real.apply(
            fs.promises,
            args.map((a) => (typeof a === "string" ? fold(a) : a)),
          )) as any)
      },
    )
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      return { files: await work(), warnings: warn.mock.calls.map(([text]) => String(text)) }
    } finally {
      for (const spy of [...calls, warn]) spy.mockRestore()
    }
  }

  it.skipIf(!LINUX).each(["a new folder", "an earlier pick"])(
    "skips a link whose name the pick has taken, in %s",
    async (kind) => {
      const dir = join(root, `case-${count++}`)
      const own = join(dir, "own")
      write(own, { "note.txt": "mine" })
      const names = Array.from({ length: 10 }, (_, i) => `name-${i}`)
      for (const name of names) {
        write(join(dir, "src"), { [`${name.toUpperCase()}/note.txt`]: "new", [`F-${name}`]: "new" })
        fs.symlinkSync(own, join(dir, "src", name))
        fs.symlinkSync(join(own, "note.txt"), join(dir, "src", `f-${name}`))
      }
      const out = join(dir, "out")
      const pick = () => withoutCase(out, () => copy(join(dir, "src"), out))
      if (kind === "an earlier pick") await pick()
      const { files, warnings } = await pick()
      expect(read(own)).toEqual({ "note.txt": "mine" })
      expect(files.length).toBe(20)
      expect(read(out)).toEqual(
        Object.fromEntries(
          names.flatMap((n) => [
            [`${n}/note.txt`, "new"],
            [`f-${n}`, "new"],
          ]),
        ),
      )
      expect(warnings.length).toBe(20)
      expect(warnings[0]).toContain("its name is taken")
    },
  )

  it("replaces an older link whose name is in other letter case", async () => {
    const dir = join(root, `case-${count++}`)
    const own = join(dir, "own")
    write(dir, { "own/note.txt": "mine", "src/A": "new", "src/B/note.txt": "new" })
    const out = join(dir, "out")
    fs.mkdirSync(out)
    fs.symlinkSync(join(own, "note.txt"), join(out, "a"))
    fs.symlinkSync(own, join(out, "b"))
    await withoutCase(out, () => copy(join(dir, "src"), out))
    expect(read(own)).toEqual({ "note.txt": "mine" })
    expect(read(out)).toEqual({ a: "new", "b/note.txt": "new" })
  })

  it.skipIf(!LINUX)("keeps a folder that holds links alone", async () => {
    const dir = join(root, `case-${count++}`)
    fs.mkdirSync(join(dir, "own"), { recursive: true })
    const names = Array.from({ length: 10 }, (_, i) => `name-${i}`)
    for (const name of names) {
      fs.mkdirSync(join(dir, "src", name.toUpperCase()), { recursive: true })
      fs.symlinkSync("note.txt", join(dir, "src", name.toUpperCase(), "link"))
      fs.symlinkSync(join(dir, "own"), join(dir, "src", name))
    }
    const out = join(dir, "out")
    const { warnings } = await withoutCase(out, () => copy(join(dir, "src"), out))
    expect(fs.readdirSync(join(dir, "own"))).toEqual([])
    expect(read(out)).toEqual(Object.fromEntries(names.map((n) => [`${n}/link`, "-> note.txt"])))
    expect(warnings.length).toBe(10)
  })

  it.skipIf(!LINUX)("keeps the first of two links by the same name", async () => {
    const dir = join(root, `case-${count++}`)
    const names = Array.from({ length: 10 }, (_, i) => `name-${i}`)
    fs.mkdirSync(join(dir, "src"), { recursive: true })
    for (const name of [...names, ...names.map((n) => n.toUpperCase())])
      fs.symlinkSync("note.txt", join(dir, "src", name))
    const out = join(dir, "out")
    const { files, warnings } = await withoutCase(out, () => copy(join(dir, "src"), out))
    expect(files.length).toBe(10)
    expect(warnings.length).toBe(10)
  })
})
