import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { linkType, resolveInside } from "../bin/utils/resolve-inside"

// A link to an absolute or odd target is made on POSIX alone: the rules read its text only.
const POSIX = process.platform !== "win32"

let top: string
let root: string
let count = 0

beforeAll(() => {
  top = mkdtempSync(join(tmpdir(), "resolve-inside-"))
  root = join(top, "repo")
  mkdirSync(join(root, "dir", "sub"), { recursive: true })
  mkdirSync(join(top, "beside"))
  writeFileSync(join(root, "file.txt"), "file")
  writeFileSync(join(root, "dir", "inner.txt"), "inner")
})
afterAll(() => rmSync(top, { recursive: true, force: true }))

// Makes a link in dir/ and says where it leads, with `root` cut off.
const lead = (target: string, sep?: string) => {
  const link = join(root, "dir", `link-${count++}`)
  symlinkSync(target, link, "file")
  return resolveInside(root, link, sep)?.slice(root.length + 1) ?? null
}

describe("resolveInside", () => {
  it.each([
    ["", ""],
    ["file.txt", "file.txt"],
    ["none.txt", "none.txt"],
    ["dir/none/none.txt", "dir/none/none.txt"],
    ["file.txt/none", "file.txt/none"],
  ])("leaves the path %j without a link as it is", (path, to) => {
    expect(resolveInside(root, join(root, path))).toBe(join(root, to))
  })

  it("gives null for a path above the root", () => {
    expect(resolveInside(root, join(root, "..", "beside"))).toBeNull()
  })

  describe.skipIf(!POSIX).each(["/", "\\"])("with the separator %j", (sep) => {
    it.each([
      ["inner.txt", "dir/inner.txt"],
      ["./sub", "dir/sub"],
      ["../file.txt", "file.txt"],
      ["sub/../../file.txt", "file.txt"],
      ["sub//../inner.txt", "dir/inner.txt"],
      ["..", ""],
      ["none.txt", "dir/none.txt"],
    ])("follows a link to %j", (target, to) => {
      expect(lead(target, sep)).toBe(join(to) === "." ? "" : join(to))
    })

    it.each([
      "../..",
      "../../beside",
      "././../../beside",
      "../../repo/file.txt",
      "/",
      "/file.txt",
      "//host/x",
    ])("gives null for a link to %j", (target) => {
      expect(lead(target, sep)).toBeNull()
    })
  })

  it
    .skipIf(!POSIX)
    .each([
      "\\file.txt",
      "\\\\host\\x",
      "\\/host/x",
      "/\\host\\x",
      "\\\\?\\C:\\x",
      "\\\\?\\UNC\\host\\x",
      "\\\\.\\pipe\\x",
      "\\??\\UNC\\host\\x",
      "\\Device\\x",
      "C:\\x",
      "C:/x",
      "C:x",
      "file.txt:part",
      "..\\..\\beside",
      "..\\../beside",
    ])("gives null for a link to %j under Windows rules", (target) => {
    expect(lead(target, "\\")).toBeNull()
  })

  it.skipIf(!POSIX).each([
    ["..\\file.txt", "file.txt"],
    ["sub\\..\\inner.txt", "dir/inner.txt"],
  ])("follows a link to %j under Windows rules", (target, to) => {
    expect(lead(target, "\\")).toBe(join(to))
  })

  it.skipIf(!POSIX)("reads a backslash as text under POSIX rules", () => {
    expect(lead("..\\..\\x")).toBe("dir/..\\..\\x")
    expect(lead("C:x")).toBe("dir/C:x")
  })

  it("gives null for a name that git keeps for itself", () => {
    expect(resolveInside(root, join(root, ".git", "config"))).toBeNull()
    expect(resolveInside(root, join(root, "dir", ".GIT"))).toBeNull()
    expect(lead("../.git/config")).toBeNull()
    expect(lead("../.gitignore")).toBe(".gitignore")
  })

  it.skipIf(!POSIX)("gives null for a part it cannot look up", () => {
    expect(lead("n".repeat(300))).toBeNull()
  })

  it.skipIf(!POSIX)("goes up from a linked folder as each system does", () => {
    symlinkSync("dir/sub", join(root, "deep"), "dir")
    symlinkSync("deep/../../x", join(root, "up"), "file")
    expect(resolveInside(root, join(root, "up"), "/")).toBe(join(root, "x"))
    expect(resolveInside(root, join(root, "up"), "\\")).toBeNull()
  })

  it("judges each link of a chain", () => {
    symlinkSync("chain-b", join(root, "chain-a"), "file")
    symlinkSync("dir/chain-c", join(root, "chain-b"), "file")
    symlinkSync("inner.txt", join(root, "dir", "chain-c"), "file")
    expect(resolveInside(root, join(root, "chain-a"))).toBe(join(root, "dir", "inner.txt"))

    symlinkSync("away-b", join(root, "away-a"), "file")
    symlinkSync(join(top, "beside"), join(root, "away-b"), "file")
    expect(resolveInside(root, join(root, "away-a"))).toBeNull()
  })

  it("judges a link that stands inside a linked folder", () => {
    symlinkSync("dir", join(root, "folder"), "dir")
    symlinkSync("../file.txt", join(root, "dir", "up.txt"), "file")
    symlinkSync("../../beside", join(root, "dir", "away"), "file")
    expect(resolveInside(root, join(root, "folder", "up.txt"))).toBe(join(root, "file.txt"))
    expect(resolveInside(root, join(root, "folder", "away", "x"))).toBeNull()
  })

  it("stops at a loop, and after 40 links", () => {
    symlinkSync("loop", join(root, "loop"), "file")
    expect(resolveInside(root, join(root, "loop"))).toBeNull()

    symlinkSync("file.txt", join(root, "step-1"), "file")
    for (let i = 2; i <= 41; i++) symlinkSync(`step-${i - 1}`, join(root, `step-${i}`), "file")
    expect(resolveInside(root, join(root, "step-40"))).toBe(join(root, "file.txt"))
    expect(resolveInside(root, join(root, "step-41"))).toBeNull()
  })
})

describe("linkType", () => {
  it.each([
    ["sub", "dir"],
    ["../dir", "dir"],
    ["inner.txt", "file"],
    ["none", "file"],
    ["../../beside", "file"],
    ...(POSIX ? [["n".repeat(300), "file"] as const] : []),
  ] as const)("a link to %j is a link to a %s", (target, type) => {
    const link = join(root, "dir", `typed-${count++}`)
    symlinkSync(target, link, "file")
    expect(linkType(root, link)).toBe(type)
  })
})
