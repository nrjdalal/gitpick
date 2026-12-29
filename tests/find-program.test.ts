import { afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import spawn from "../bin/external/nano-spawn"
import { findProgram } from "../bin/utils/find-program"

// The names that the search asks for, and what it finds on a made-up disk.
const find = async (PATH: string, disk: string[], name = "git") => {
  const asked: string[] = []
  const found = await findProgram(name, PATH, "win32", async (at) => {
    asked.push(at)
    return disk.includes(at)
  })
  return { asked, found }
}

describe("findProgram", () => {
  it.each(["linux", "darwin"])("keeps the name on %s", async (platform) => {
    const never = () => Promise.reject(new Error("no search"))
    expect(await findProgram("git", "/usr/bin", platform, never)).toBe("git")
  })

  it.each(["C:\\node\\node.exe", "C:/node/node.exe", ".\\git"])(
    "keeps the path %s",
    async (name) => {
      expect(await find("C:\\a", ["C:\\a\\git.exe"], name)).toEqual({ asked: [], found: name })
    },
  )

  it("takes the first folder of PATH that holds the program", async () => {
    const disk = ["C:\\b\\git.exe", "C:\\c\\git.exe"]
    expect((await find("C:\\a;C:\\b;C:\\c", disk)).found).toBe("C:\\b\\git.exe")
  })

  it("asks for full paths in absolute folders alone", async () => {
    const PATH = [
      "",
      ".",
      "bin",
      "..\\bin",
      "C:",
      "C:bin",
      "\\bin",
      "/bin",
      "%TOOLS%",
      "C:\\a",
      "d:/b/",
      "\\\\host\\share",
    ].join(";")
    const { asked, found } = await find(PATH, [])
    expect(found).toBeNull()
    const folders = ["C:\\a", "d:\\b", "\\\\host\\share"]
    const names = (...list: string[]) => folders.flatMap((f) => list.map((n) => `${f}\\${n}`))
    expect(asked).toEqual([...names("git.com", "git.exe"), ...names("git.bat", "git.cmd")])
  })

  it.each(['C:\\x;"C:\\a b"', 'C:\\x;"C:\\a b";', 'C:\\x;C:\\"a b"'])(
    "reads the quotes in %s",
    async (PATH) => {
      expect((await find(PATH, ["C:\\a b\\git.exe"])).found).toBe("C:\\a b\\git.exe")
    },
  )

  it("reads a ; in quotes as a part of the folder", async () => {
    const { found } = await find('"C:\\a;b";C:\\c', ["C:\\a;b\\git.exe", "C:\\c\\git.exe"])
    expect(found).toBe("C:\\a;b\\git.exe")
  })

  it("takes a program in a later folder before a script in an earlier one", async () => {
    const disk = ["C:\\a\\git.cmd", "C:\\b\\git.exe"]
    expect((await find("C:\\a;C:\\b", disk)).found).toBe("C:\\b\\git.exe")
  })

  it.each(["git.cmd", "git.bat"])("takes %s when there is no program", async (name) => {
    expect((await find("C:\\a;C:\\b", [`C:\\b\\${name}`])).found).toBe(`C:\\b\\${name}`)
  })
})

describe("spawn on Windows", () => {
  const { PATH } = process.env
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  afterEach(() => {
    process.env.PATH = PATH
    Object.defineProperty(process, "platform", platform)
  })

  it("stops with one line when git is in no folder of PATH", async () => {
    process.env.PATH = "."
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    await expect(spawn("git", ["--version"])).rejects.toThrow(/^Could not find git in PATH$/)
  })

  // Here the shell is sh, which takes a "\\" in quotes as a part of the name too.
  it.skipIf(platform.value === "win32")("puts the path of a script in quotes", async () => {
    const script = "C:\\a (new) folder\\git.cmd"
    const dir = fs.mkdtempSync(join(tmpdir(), "gitpick-script-test-"))
    fs.writeFileSync(join(dir, script), "#!/bin/sh\necho started\n", { mode: 0o755 })
    process.env.PATH = dir
    Object.defineProperty(process, "platform", { ...platform, value: "win32" })
    try {
      expect((await spawn(script, ["add"])).stdout).toBe("started")
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })
})
