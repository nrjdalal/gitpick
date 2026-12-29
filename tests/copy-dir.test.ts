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
