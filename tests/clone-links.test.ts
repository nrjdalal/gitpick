import { afterAll, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { LINKS_AS_FILES, makeCloneLinks } from "../bin/utils/clone-links"

setDefaultTimeout(60000)

const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "gitpick-clone-links-test-")))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, args: string[], input = "") =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@gitpick.dev", ...args], {
    cwd,
    input,
  })
    .toString()
    .trim()

// Clones a repo with these links and files, with each link written as a file.
let count = 0
const makeClone = (links: Record<string, string>, files: Record<string, string>) => {
  const repo = join(root, `repo-${count}`)
  const clone = join(root, `clone-${count++}`)
  fs.mkdirSync(repo)
  git(repo, ["init", "-q", "-b", "main"])
  for (const [mode, entries] of [["120000", links] as const, ["100644", files] as const])
    for (const [name, text] of Object.entries(entries)) {
      const id = git(repo, ["hash-object", "-w", "--stdin"], text)
      git(repo, ["update-index", "--add", "--cacheinfo", `${mode},${id},${name}`])
    }
  git(repo, ["commit", "-q", "--no-gpg-sign", "-m", "files"])
  git(root, [...LINKS_AS_FILES, "clone", "-q", repo, clone])
  return clone
}

const leadsTo = (at: string) => fs.readlinkSync(at).replaceAll("\\", "/")

describe("makeCloneLinks", () => {
  let clone: string
  beforeEach(() => {
    clone = makeClone(
      { "a link": "file.txt", "folder/up": "../file.txt", beside: "../beside", chain: "beside" },
      { "file.txt": "file", "folder/text": "../file.txt" },
    )
  })

  it("starts from a clone with no link", () => {
    for (const name of ["a link", "folder/up", "beside", "chain"])
      expect(fs.lstatSync(join(clone, name)).isFile()).toBe(true)
  })

  it("makes each link of git's list, and no other file, a link", async () => {
    await makeCloneLinks(clone)
    expect(leadsTo(join(clone, "a link"))).toBe("file.txt")
    expect(leadsTo(join(clone, "folder/up"))).toBe("../file.txt")
    expect(leadsTo(join(clone, "beside"))).toBe("../beside")
    expect(leadsTo(join(clone, "chain"))).toBe("beside")
    expect(fs.readFileSync(join(clone, "folder/text"), "utf8")).toBe("../file.txt")
    expect(fs.lstatSync(join(clone, "folder/text")).isFile()).toBe(true)
    expect(fs.lstatSync(join(clone, "file.txt")).isFile()).toBe(true)
  })

  it("asks for nothing at the end of a link", async () => {
    const calls = (["stat", "realpath", "access", "open"] as const).map((name) =>
      spyOn(fs.promises, name),
    )
    const lstat = spyOn(fs.promises, "lstat")
    const symlink = spyOn(fs.promises, "symlink")
    try {
      await makeCloneLinks(clone)
      expect(calls.flatMap((call) => call.mock.calls)).toEqual([])
      expect(symlink.mock.calls.map((call) => call[2])).toEqual(["file", "file", "file", "file"])
      // Every look at a file comes before the first link.
      expect(Math.max(...lstat.mock.invocationCallOrder)).toBeLessThan(
        Math.min(...symlink.mock.invocationCallOrder),
      )
    } finally {
      for (const call of [...calls, lstat, symlink]) call.mockRestore()
    }
  })

  it("makes links that lead to a folder, and through it to a file", async () => {
    const clone = makeClone(
      { "a-link": "b-link", "b-link": "folder", "c-link": "b-link/text" },
      { "folder/text": "text" },
    )
    await makeCloneLinks(clone)
    // In Node, as GitPick runs, with the calls that -i makes.
    const look = `const fs = require("node:fs")
      const see = (at) => (fs.statSync(at).isDirectory() ? "folder" : fs.readFileSync(at, "utf8"))
      const all = process.argv.slice(1).map((at) => {
        try { return see(at) } catch (err) { return err.code }
      })
      console.log(JSON.stringify(all))`
    const paths = ["a-link", "b-link", "a-link/text", "b-link/text", "c-link"]
    const seen = execFileSync("node", ["-e", look, ...paths], { cwd: clone }).toString()
    expect(JSON.parse(seen)).toEqual(["folder", "folder", "text", "text", "text"])
  })

  it("leaves a file by a link's name that holds something else", async () => {
    fs.writeFileSync(join(clone, "a link"), "other")
    await makeCloneLinks(clone)
    expect(fs.readFileSync(join(clone, "a link"), "utf8")).toBe("other")
    expect(fs.lstatSync(join(clone, "a link")).isFile()).toBe(true)
    expect(leadsTo(join(clone, "folder/up"))).toBe("../file.txt")
  })

  it.each([
    ["", ["a link", "beside", "chain", "folder/up"]],
    ["folder", ["folder/up"]],
    ["folder/", ["folder/up"]],
    ["beside/file.txt", ["beside"]],
    ["folder/up", ["folder/up"]],
    ["fold", []],
  ])(
    "leaves the file when the link cannot be made, and says so for a pick of %j",
    async (at, said) => {
      const error = Object.assign(new Error("no right"), { code: "EPERM" })
      const symlink = spyOn(fs.promises, "symlink").mockRejectedValue(error)
      const warn = spyOn(console, "warn").mockImplementation(() => {})
      try {
        await makeCloneLinks(clone, at)
        expect(warn.mock.calls.map(([text]) => Bun.stripANSI(text))).toEqual(
          said.map((name) => `  Warning: symlink ${name} stays a text file: EPERM`),
        )
      } finally {
        symlink.mockRestore()
        warn.mockRestore()
      }
      expect(fs.lstatSync(join(clone, "a link")).isFile()).toBe(true)
      expect(fs.readFileSync(join(clone, "a link"), "utf8")).toBe("file.txt")
    },
  )
})
