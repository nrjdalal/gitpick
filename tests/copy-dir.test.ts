import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { copyDir } from "../bin/utils/copy-dir"

describe("copyDir when symlink() fails", () => {
  let root: string
  beforeAll(() => {
    root = fs.mkdtempSync(join(tmpdir(), "gitpick-copy-dir-test-"))
    fs.mkdirSync(join(root, "src"))
    fs.writeFileSync(join(root, "src", "file.txt"), "content")
    fs.symlinkSync("file.txt", join(root, "src", "link.txt"))
  })
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  async function copyFailingWith(code: string) {
    const symlink = spyOn(fs.promises, "symlink").mockRejectedValue(
      Object.assign(new Error(code), { code }),
    )
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const files = await copyDir(join(root, "src"), join(root, code))
      return { files, warnings: warn.mock.calls.length }
    } finally {
      symlink.mockRestore()
      warn.mockRestore()
    }
  }

  it("EPERM warns once, skips the link and copies the rest", async () => {
    expect(await copyFailingWith("EPERM")).toEqual({ files: ["file.txt"], warnings: 1 })
    expect(fs.readdirSync(join(root, "EPERM"))).toEqual(["file.txt"])
  })

  for (const code of ["EACCES", "ENOSPC"]) {
    it(`${code} fails the pick`, async () => {
      await expect(copyFailingWith(code)).rejects.toThrow(code)
    })
  }
})

describe("copyDir and the names git keeps for itself", () => {
  it("copies none of them, and every name that only looks like one", async () => {
    const root = fs.mkdtempSync(join(tmpdir(), "gitpick-copy-dir-test-"))
    const src = join(root, "src")
    fs.mkdirSync(join(src, "folder", ".GIT"), { recursive: true })
    fs.writeFileSync(join(src, "folder", ".GIT", "config"), "text")
    fs.writeFileSync(join(src, "git~1"), "text")
    fs.writeFileSync(join(src, ".gitignore"), "text")
    fs.writeFileSync(join(src, "folder", "a.git"), "text")
    try {
      const files = await copyDir(src, join(root, "out"))
      expect(files.sort()).toEqual([".gitignore", join("folder", "a.git")])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform !== "linux")("copyDir and a name that is not valid UTF-8", () => {
  it("skips it with a warning, and copies the rest", async () => {
    const root = fs.mkdtempSync(join(tmpdir(), "gitpick-copy-dir-test-"))
    const src = join(root, "clone", "src")
    const out = join(root, "picks", "out")
    fs.mkdirSync(src, { recursive: true })
    fs.writeFileSync(join(src, "file.txt"), "text")
    fs.writeFileSync(join(root, "beside.txt"), "beside")
    fs.writeFileSync(join(root, "clone", "near.txt"), "near")
    // readdir gives both names of a pair as the same string, in any order.
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(
        Buffer.concat([Buffer.from(join(src, `${i}-`)), Buffer.from([0xff])]),
        "text",
      )
      fs.symlinkSync(i % 2 ? join(root, "beside.txt") : "../near.txt", join(src, `${i}-\ufffd`))
    }
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(await copyDir(src, out)).toEqual(["file.txt"])
      expect(fs.readdirSync(out)).toEqual(["file.txt"])
      expect(fs.readdirSync(join(root, "picks"))).toEqual(["out"])
      expect(warn.mock.calls.length).toBe(80)
      expect(warn.mock.calls[0][0]).toContain("its name is not valid UTF-8")
    } finally {
      warn.mockRestore()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
