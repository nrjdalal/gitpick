import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { gzipSync } from "node:zlib"

import { cloneAction } from "../bin/utils/clone-action"
import { LINKS_AS_FILES, makeCloneLinks } from "../bin/utils/clone-links"
import { copyDir, createCopyContext } from "../bin/utils/copy-dir"
import { reanchorIfPathMissing } from "../bin/utils/resolve-ref"

const CLI = ["node", resolve("dist/index.mjs")]
const POSIX = process.platform !== "win32"
const OUTSIDE = "This link leads outside the repo"

// git and the terminal take their time on some systems.
setDefaultTimeout(60000)

let root: string
let beside: string
let env: Record<string, string>
let count = 0
const target = () => join(root, "picks", String(count++))
// What a pick leaves in the temp folder, without the cache that Apple's git keeps there.
const leftOver = () => fs.readdirSync(join(root, "tmp")).filter((name) => name !== "xcrun_db")

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: { ...process.env, ...env }, stdio: "pipe" }).toString()

// A repo on this disk that git finds under https://github.com/owner/<name>.
const makeRepo = (name: string, files: Record<string, string>, links: Record<string, string>) => {
  const dir = join(root, "host", "owner", `${name}.git`)
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(dir, file)), { recursive: true })
    fs.writeFileSync(join(dir, file), text)
  }
  for (const [link, to] of Object.entries(links)) {
    fs.mkdirSync(dirname(join(dir, link)), { recursive: true })
    fs.symlinkSync(to, join(dir, link), "file")
  }
  git(dir, "init", "-q", "-b", "main")
  git(dir, "add", "-A", "-f")
  git(dir, "commit", "-q", "-m", "files")
  return dir
}

const run = async (...args: string[]) => {
  const proc = Bun.spawn([...CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  })
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { output: out + err, exitCode: await proc.exited }
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gitpick-links-test-")))
  beside = join(root, "beside")
  fs.mkdirSync(join(root, "tmp"))
  fs.mkdirSync(join(beside, "folder"), { recursive: true })
  fs.writeFileSync(join(beside, "note.txt"), "a note that is beside the repo")
  fs.writeFileSync(join(beside, "folder", "note.txt"), "a note that is beside the repo")
  fs.writeFileSync(join(beside, "rules.txt"), "*.txt\n")
  env = {
    GIT_AUTHOR_NAME: "gitpick test",
    GIT_AUTHOR_EMAIL: "test@gitpick.dev",
    GIT_COMMITTER_NAME: "gitpick test",
    GIT_COMMITTER_EMAIL: "test@gitpick.dev",
    // GitPick takes no token of this machine.
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    TEMP: join(root, "tmp"),
    TMP: join(root, "tmp"),
    TMPDIR: join(root, "tmp"),
    GIT_CONFIG_COUNT: "6",
    GIT_CONFIG_KEY_0: `url.file://${join(root, "host").replaceAll("\\", "/")}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: "commit.gpgsign",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "tag.gpgsign",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "http.proxy",
    GIT_CONFIG_VALUE_3: "http://127.0.0.1:1",
    GIT_CONFIG_KEY_4: "core.symlinks",
    GIT_CONFIG_VALUE_4: "true",
    GIT_CONFIG_KEY_5: "protocol.file.allow",
    GIT_CONFIG_VALUE_5: "always",
  }
  makeRepo(
    "repo",
    {
      "file.txt": "file",
      "folder/inner.txt": "inner",
      "sized/four.txt": "four",
      "ruled/a.txt": "a",
      "ruled/a.md": "a",
      "free/a.txt": "a",
      "rules.txt": "*.txt\n",
    },
    {
      "in.txt": "file.txt",
      "in-two.txt": "in.txt",
      indir: "folder",
      "folder/up.txt": "../file.txt",
      "deep/updir": "../folder",
      "out.txt": join(beside, "note.txt"),
      "out-two.txt": "out.txt",
      "climb.txt": "../climbed.txt",
      outdir: join(beside, "folder"),
      "conf.txt": ".git/config",
      gitdir: ".git",
      "sized/link.txt": join(beside, "note.txt"),
      "ruled/.gitpickignore": "../rules.txt",
      "free/.gitpickignore": join(beside, "rules.txt"),
    },
  )
})

afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe("a pick that is a link", () => {
  it.each(["blob/main/in.txt", "blob/main/in-two.txt", "blob/main/folder/up.txt"])(
    "%s gives the file in the repo",
    async (at) => {
      const t = target()
      const { exitCode } = await run(`owner/repo/${at}`, join(t, "pick.txt"))
      expect(exitCode).toBe(0)
      expect(fs.readFileSync(join(t, "pick.txt"), "utf8")).toBe("file")
    },
  )

  it("tree/main/indir gives the folder in the repo", async () => {
    const t = target()
    const { exitCode } = await run("owner/repo/tree/main/indir", t)
    expect(exitCode).toBe(0)
    expect(fs.readdirSync(t).sort()).toEqual(["inner.txt", "up.txt"])
  })

  it.each([
    "blob/main/out.txt",
    "blob/main/out-two.txt",
    "blob/main/climb.txt",
    "blob/main/outdir/note.txt",
    "tree/main/outdir",
    "blob/main/conf.txt",
    "tree/main/gitdir",
    "blob/main/.git/config",
  ])("%s stops with one line and copies nothing", async (at) => {
    const t = target()
    const { output, exitCode } = await run(`owner/repo/${at}`, join(t, "pick.txt"))
    expect(exitCode).toBe(1)
    expect(output).toContain(OUTSIDE)
    expect(fs.existsSync(t)).toBe(false)
    expect(leftOver()).toEqual([])
  })
})

describe("a folder with links", () => {
  it("keeps every link as it is", async () => {
    const t = target()
    const { exitCode } = await run("owner/repo/tree/main", t)
    expect(exitCode).toBe(0)
    expect(fs.readlinkSync(join(t, "in.txt"))).toBe("file.txt")
    expect(fs.readlinkSync(join(t, "indir"))).toBe("folder")
    expect(fs.readlinkSync(join(t, "out.txt"))).toBe(join(beside, "note.txt"))
    expect(fs.readlinkSync(join(t, "climb.txt"))).toBe(join("..", "climbed.txt"))
    expect(fs.readlinkSync(join(t, "conf.txt"))).toBe(join(".git", "config"))
    expect(fs.readlinkSync(join(t, "gitdir"))).toBe(".git")
    expect(fs.readFileSync(join(t, "indir", "inner.txt"), "utf8")).toBe("inner")
  })

  it("--commit takes each link as a link", async () => {
    const t = target()
    const { output } = await run("owner/repo/tree/main", t, "--commit", "pick")
    expect(output).not.toContain("Skipping")
    const modes = git(t, "ls-tree", "-r", "HEAD").trim().split("\n")
    const links = modes.filter((l) => l.startsWith("120000 ")).map((l) => l.split("\t")[1])
    expect(links).toEqual(
      git(join(root, "host", "owner", "repo.git"), "ls-tree", "-r", "HEAD")
        .split("\n")
        .filter((l) => l.startsWith("120000 "))
        .map((l) => l.split("\t")[1]),
    )
    expect(git(t, "show", "HEAD:folder/up.txt")).toBe("../file.txt")
  })

  it("-r keeps the links of a submodule", async () => {
    const sub = makeRepo(
      "sub",
      { "file.txt": "sub", "two/a.txt": "a" },
      { "two/up": "../file.txt" },
    )
    const dir = makeRepo("outer", { "file.txt": "outer" }, { link: "file.txt" })
    fs.writeFileSync(join(dir, ".gitmodules"), '[submodule "sub"]\npath = sub\nurl = ../sub.git\n')
    git(
      dir,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${git(sub, "rev-parse", "HEAD").trim()},sub`,
    )
    git(dir, "add", ".gitmodules")
    git(dir, "commit", "-q", "-m", "submodule")
    git(dir, "branch", "v/next")
    for (const branch of ["main", "v/next"]) {
      const t = target()
      const { exitCode } = await run(`owner/outer/tree/${branch}`, t, "-r")
      expect(exitCode).toBe(0)
      expect(fs.readlinkSync(join(t, "link"))).toBe("file.txt")
      expect(fs.readlinkSync(join(t, "sub", "two", "up"))).toBe(join("..", "file.txt"))
      expect(fs.readFileSync(join(t, "sub", "two", "up"), "utf8")).toBe("sub")
    }

    // One list of git names the links of every submodule too.
    const clone = join(root, "outer-clone")
    const from = "https://github.com/owner/outer.git"
    git(root, ...LINKS_AS_FILES, "clone", "-q", "--recursive", from, clone)
    const links = [join(clone, "link"), join(clone, "sub", "two", "up")]
    for (const link of links) expect(fs.lstatSync(link).isFile()).toBe(true)
    await makeCloneLinks(clone, "", true)
    for (const link of links) expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
  })

  it("counts a link as itself in the --verbose size", async () => {
    const { output } = await run("owner/repo/tree/main/sized", target(), "--verbose")
    expect(output).toContain(`2 (${"four".length + join(beside, "note.txt").length} B)`)
  })

  it("--tree colors a link to a folder of the pick alone", async () => {
    env.FORCE_COLOR = "1"
    const { output } = await run("owner/repo/tree/main", target(), "--tree")
    delete env.FORCE_COLOR
    expect(output).toContain("-> \x1b[36mfolder\x1b[39m\n")
    expect(output).toContain(`-> \x1b[36m${join("..", "folder")}\x1b[39m\n`)
    expect(output).toContain(`-> ${join(beside, "folder")}\n`)
  })

  it("reads a .gitpickignore link in the repo", async () => {
    const t = target()
    const { output } = await run("owner/repo/tree/main/ruled", t)
    expect(output).not.toContain("Warning")
    expect(fs.readdirSync(t)).toEqual(["a.md"])
  })

  it("says that it reads no .gitpickignore link that leads outside", async () => {
    const t = target()
    const { output } = await run("owner/repo/tree/main/free", t)
    expect(output).toContain("Warning: skipped .gitpickignore, it leads outside")
    expect(fs.readdirSync(t)).toEqual(["a.txt"])
  })
})

describe.skipIf(!POSIX)("--interactive", () => {
  const plain = (screen: string) => Bun.stripANSI(screen)

  // Opens the picker in a terminal and types each key once the screen is drawn.
  const pick = async (args: string[], keys: string[]) => {
    let screen = ""
    const proc = Bun.spawn([...CLI, ...args, "-i"], {
      env: { ...process.env, ...env, TERM: "xterm-256color" },
      terminal: {
        cols: 200,
        rows: 60,
        data: (_terminal, data) => {
          screen += new TextDecoder().decode(data)
        },
      },
    })
    const drawn = async (from: number) => {
      while (!/q:(quit|back)/.test(screen.slice(from)) && proc.exitCode === null)
        await Bun.sleep(10)
    }
    let from = 0
    for (const key of keys) {
      await drawn(from)
      from = screen.length
      proc.terminal!.write(key)
    }
    if (!keys.length) {
      await drawn(0)
      proc.kill()
    }
    const exitCode = await proc.exited
    // The terminal can still hold text when the process has ended.
    for (let seen = -1; seen !== screen.length; await Bun.sleep(50)) seen = screen.length
    return { exitCode, screen }
  }

  it("copies the picks in the repo and skips a link that leads outside", async () => {
    const t = target()
    const { screen, exitCode } = await pick(["owner/repo/tree/main", t], [".", "c"])
    expect(exitCode).toBe(0)
    expect(fs.readFileSync(join(t, "in.txt"), "utf8")).toBe("file")
    expect(fs.readdirSync(join(t, "indir")).sort()).toEqual(["inner.txt", "up.txt"])
    for (const link of ["out.txt", "out-two.txt", "climb.txt", "outdir", "conf.txt", "gitdir"]) {
      expect(screen).toContain(`Warning: skipped ${link}, it leads outside the repo`)
      expect(fs.existsSync(join(t, link))).toBe(false)
    }
  })

  it.skipIf(process.platform !== "linux")(
    "skips a link that goes on to a name that is not valid UTF-8",
    async () => {
      const dir = makeRepo("bytes", { "sub/file.txt": "file" }, {})
      const odd = Buffer.concat([Buffer.from("b"), Buffer.from([0xff])])
      fs.symlinkSync(join(beside, "note.txt"), Buffer.concat([Buffer.from(`${dir}/`), odd]))
      fs.symlinkSync(Buffer.concat([Buffer.from("../"), odd]), join(dir, "sub", "a"))
      git(dir, "add", "-A")
      git(dir, "commit", "-q", "-m", "links")
      const t = target()
      const sub = await pick(["owner/bytes/tree/main/sub", t], [".", "c"])
      expect(fs.readdirSync(t)).toEqual(["file.txt"])
      expect(sub.screen).toContain("Warning: skipped a, it leads outside the repo")
      // The odd link itself is not in the list.
      const all = await pick(["owner/bytes/tree/main", target()], ["q"])
      expect(all.screen).toContain("(3 entries)")
    },
  )

  it("follows a link out of the picked folder when it stays in the repo", async () => {
    const t = target()
    await pick(["owner/repo/tree/main/folder", t], [".", "c"])
    expect(fs.readFileSync(join(t, "up.txt"), "utf8")).toBe("file")
  })

  it("reads a .gitpickignore link out of the picked folder", async () => {
    const t = target()
    await pick(["owner/repo/tree/main/ruled", t], [".", "c"])
    expect(fs.readdirSync(t)).toEqual(["a.md"])
  })

  it.each(["with git", "without git"])(
    "keeps the links of a local folder %s, and marks one to its own folder alone",
    async (kind) => {
      const files = { "folder/file.txt": "file" }
      const links = { indir: "folder", outdir: join(beside, "folder") }
      const dir = makeRepo(`local-${kind.split(" ")[0]}`, files, links)
      if (kind === "without git") fs.rmSync(join(dir, ".git"), { recursive: true })
      const t = target()
      const { screen } = await pick([dir, t], [".", "c"])
      expect(plain(screen)).toContain("indir -> folder/")
      expect(screen).not.toContain(`${links.outdir}/`)
      expect(fs.readlinkSync(join(t, "indir"))).toBe("folder")
      expect(fs.readlinkSync(join(t, "outdir"))).toBe(links.outdir)
    },
  )

  it.skipIf(process.platform !== "linux")(
    "lists no name of a local folder that is not valid UTF-8",
    async () => {
      const dir = join(root, "odd-names")
      fs.mkdirSync(dir)
      fs.writeFileSync(join(dir, "file.txt"), "file")
      // readdir gives the folder and the link as the same string.
      fs.mkdirSync(Buffer.concat([Buffer.from(join(dir, "d")), Buffer.from([0xff])]))
      fs.symlinkSync(join(beside, "folder"), join(dir, "d\ufffd"))
      const { screen } = await pick([dir, target()], ["q"])
      expect(screen).toContain("file.txt")
      expect(screen).not.toContain("note.txt")
      expect(screen).not.toContain("\ufffd")
    },
  )

  it("marks a link to a folder of the repo alone", async () => {
    const { screen } = await pick(["owner/repo/tree/main", target()], ["q"])
    expect(plain(screen)).toContain("indir -> folder/")
    expect(screen).not.toContain(`${join(beside, "folder")}/`)
  })

  it("stops when the picked folder is a link that leads outside", async () => {
    const t = target()
    const { screen, exitCode } = await pick(["owner/repo/tree/main/outdir", t], [])
    expect(exitCode).toBe(1)
    expect(screen).toContain(OUTSIDE)
    expect(fs.existsSync(t)).toBe(false)
    expect(leftOver()).toEqual([])
  })

  it.each(["in.txt", "in-two.txt", "folder/up.txt"])(
    "copies the file that %s leads to",
    async (at) => {
      const t = target()
      const { screen, exitCode } = await pick(
        [`owner/repo/blob/main/${at}`, join(t, "out.txt")],
        [],
      )
      expect(exitCode).toBe(0)
      expect(screen).toContain("Copied 1 file")
      expect(fs.lstatSync(join(t, "out.txt")).isFile()).toBe(true)
      expect(fs.readFileSync(join(t, "out.txt"), "utf8")).toBe("file")
      expect(leftOver()).toEqual([])
    },
  )

  it.each(["out.txt", "out-two.txt", "climb.txt", "conf.txt"])(
    "stops when the picked file %s is a link that leads outside",
    async (at) => {
      const t = target()
      const { screen, exitCode } = await pick(
        [`owner/repo/blob/main/${at}`, join(t, "out.txt")],
        [],
      )
      expect(exitCode).toBe(1)
      expect(screen).toContain(OUTSIDE)
      expect(fs.existsSync(t)).toBe(false)
      expect(leftOver()).toEqual([])
    },
  )

  it("previews a link in the repo, and no link that leads outside", async () => {
    makeRepo(
      "previews",
      { "z.txt": "text of the file" },
      { "a.txt": "z.txt", "b.txt": "c.txt", "c.txt": join(beside, "note.txt") },
    )
    const preview = async (...down: string[]) =>
      (await pick(["owner/previews/tree/main", target()], [...down, "\r", "q", "q"])).screen
    expect(await preview("j")).toContain("text of the file")
    const screen = await preview("j", "j")
    expect(screen).toContain("(unable to read file)")
    expect(screen).not.toContain("a note that is beside the repo")
  })

  it("previews a link out of the picked folder when it stays in the repo", async () => {
    makeRepo("shared", { "z.txt": "text of the file" }, { "sub/a.txt": "../z.txt" })
    const { screen } = await pick(["owner/shared/tree/main/sub", target()], ["j", "\r", "q", "q"])
    expect(screen).toContain("text of the file")
  })
})

describe("symlink() always gets a type", () => {
  it("in every call in bin/", async () => {
    const calls: string[] = []
    for (const file of new Bun.Glob("**/*.ts").scanSync("bin")) {
      const text = await Bun.file(join("bin", file)).text()
      calls.push(...(text.match(/\bsymlink(Sync)?\(\w.*\)$/gm) ?? []))
    }
    expect(calls.length).toBe(4)
    for (const call of calls) expect(call).toMatch(/^symlink\(\w+, \w+, ("file"|type)\)$/)
  })

  it("copyDir says dir for a link to a folder of the repo, and file for the rest", async () => {
    const src = join(root, "typed")
    fs.mkdirSync(join(src, "pick"), { recursive: true })
    fs.mkdirSync(join(src, "z-dir"))
    fs.mkdirSync(join(src, "pick", "z-dir"))
    fs.writeFileSync(join(src, "pick", "file.txt"), "file")
    const links: Record<string, [string, string]> = {
      "a-link": ["z-dir", "dir"],
      "b-link": ["a-link", "dir"],
      "c-link": ["file.txt", "file"],
      "d-link": ["../z-dir", "dir"],
      "e-link": [join(beside, "folder"), "file"],
      "f-link": ["none", "file"],
    }
    if (POSIX) links["g-link"] = ["n".repeat(300), "file"]
    for (const [name, [to]] of Object.entries(links)) fs.symlinkSync(to, join(src, "pick", name))
    const symlink = spyOn(fs.promises, "symlink").mockResolvedValue(undefined)
    try {
      const dest = join(root, "typed-out")
      await copyDir(join(src, "pick"), dest, createCopyContext(join(src, "pick"), src))
      const got = Object.fromEntries(
        symlink.mock.calls.map(([, at, type]) => [String(at).slice(dest.length + 1), type]),
      )
      expect(got).toEqual(
        Object.fromEntries(Object.entries(links).map(([name, [, type]]) => [name, type])),
      )
    } finally {
      symlink.mockRestore()
    }
  })
})

// The first entry of an archive is its top folder.
const tarEntry = (name: string, type: string, linkname = "", text = "") => {
  const h = Buffer.alloc(512)
  h.write(name, 0)
  h.write("0000644\0", 100)
  h.write(text.length.toString(8).padStart(11, "0") + "\0", 124)
  h.write(type, 156)
  h.write(linkname, 157)
  return Buffer.concat([h, Buffer.from(text.padEnd(Math.ceil(text.length / 512) * 512, "\0"))])
}

describe("a path that leads outside is not a path of the repo", () => {
  const withEnv = async <T>(work: () => Promise<T>) => {
    const old = { ...process.env }
    Object.assign(process.env, env)
    try {
      return await work()
    } finally {
      for (const key of Object.keys(env)) {
        if (old[key] === undefined) delete process.env[key]
        else process.env[key] = old[key]
      }
    }
  }

  it("--fast takes the clone when the archive holds such a link", async () => {
    makeRepo("changed", { "pick/file.txt": "from the clone" }, {})
    const archive = gzipSync(
      Buffer.concat([
        tarEntry("top/pick", "2", join(beside, "folder")),
        tarEntry("top/other.txt", "0", "", "other"),
        Buffer.alloc(1024),
      ]),
    )
    const fetched = spyOn(globalThis, "fetch").mockResolvedValue(new Response(archive))
    const symlink = spyOn(fs.promises, "symlink")
    const t = target()
    try {
      const config = { token: "", host: "github.com" as const, owner: "owner" }
      const { cloneStrategy } = await withEnv(() =>
        cloneAction(
          { ...config, repository: "changed", branch: "main", type: "tree", path: "pick" },
          { fast: true, quiet: true },
          t,
        ),
      )
      expect(cloneStrategy).toBe("shallow")
      expect(fs.readFileSync(join(t, "file.txt"), "utf8")).toBe("from the clone")
      expect(symlink.mock.calls.map((call) => call[2])).toEqual(["file"])
    } finally {
      fetched.mockRestore()
      symlink.mockRestore()
    }
  })

  it("a tag that holds such a link gives way to the longer branch", async () => {
    const dir = makeRepo("tagged", { "file.txt": "file" }, { next: join(beside, "folder") })
    git(dir, "tag", "v")
    git(dir, "switch", "-q", "-c", "v/next")
    const clone = join(root, "tagged-clone")
    git(root, "clone", "-q", "--config", "core.symlinks=true", "--branch", "v", dir, clone)
    const config = { branch: "v", path: "next", refSegments: ["v", "next"] }
    expect(await reanchorIfPathMissing(dir, clone, config, false, "shallow")).not.toBeNull()
    expect(config).toMatchObject({ branch: "v/next", path: "" })
  })
})
