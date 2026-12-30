import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import spawn from "@/external/nano-spawn"
import { yellow } from "@/external/yoctocolors"

// With this setting git writes each link as a file that holds the link's target, and
// makeCloneLinks turns those files into links. So a clone on Windows holds the links
// of the repo whatever git's own setting is.
export const LINKS_AS_FILES = ["-c", "core.symlinks=false"]

// True when `text` is what git stored under `id`.
const isBlob = (text: Buffer, id: string) =>
  createHash(id.length === 40 ? "sha1" : "sha256")
    .update(`blob ${text.length}\0`)
    .update(text)
    .digest("hex") === id

// Make the links of a clone that git wrote as files. A file stays when it holds
// something else ("A" and "a" are one file on Windows), or when the link cannot be
// made, with a warning for one in `picked`, the path of the pick.
export const makeCloneLinks = async (repoDir: string, picked = "", recursive = false) => {
  const list = (...more: string[]) =>
    spawn("git", ["ls-files", "-s", "-z", ...more], { cwd: repoDir })
  // git before 2.36 lists no submodule this way, so their links stay files there.
  const { stdout } = await (recursive ? list("--recurse-submodules").catch(() => list()) : list())

  // Read every file before the first link is made, so no path here goes through a link.
  const links: [name: string, at: string, text: Buffer][] = []
  for (const entry of stdout.split("\0")) {
    const [, id, name] = entry.match(/^120000 (\w+) 0\t([^]+)$/) ?? []
    if (!id || !name) continue
    const at = path.join(repoDir, name)
    if (!(await fs.promises.lstat(at).catch(() => null))?.isFile()) continue
    const text = await fs.promises.readFile(at)
    if (isBlob(text, id)) links.push([name, at, text])
  }

  const prefix = picked && `${picked}/`
  for (const [name, at, text] of links) {
    const target = text.toString()
    await fs.promises.rm(at)
    try {
      // The type is a stand-in, as in untar; copy-dir picks the one of the final link.
      await fs.promises.symlink(target, at, "file")
    } catch (err: any) {
      await fs.promises.writeFile(at, text)
      if (`${name}/`.startsWith(prefix))
        console.warn(yellow(`  Warning: symlink ${name} stays a text file: ${err.code}`))
    }
  }
}
