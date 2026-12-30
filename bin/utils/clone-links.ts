import fs from "node:fs"
import path from "node:path"

import spawn from "@/external/nano-spawn"
import { yellow } from "@/external/yoctocolors"
import { linkType } from "@/utils/resolve-inside"

type Link = [name: string, file: string, text: Buffer]

// With this setting git writes each link as a file that holds the link's target, and
// makeCloneLinks turns those files into links. So a clone on Windows holds the links
// of the repo whatever git's own setting is.
export const LINKS_AS_FILES = ["-c", "core.symlinks=false"]

// Make the links of a clone that git wrote as files. A file stays when it holds
// something else ("A" and "a" are one file on Windows), or when the link cannot be
// made, with a warning for one in `picked`, the path of the pick.
export const makeCloneLinks = async (repoDir: string, picked = "", recursive = false) => {
  const list = (...more: string[]) =>
    spawn("git", ["ls-files", "-s", "-z", ...more], { cwd: repoDir })
  // git before 2.36 lists no submodule this way, so their links stay files there.
  const { stdout } = await (recursive ? list("--recurse-submodules").catch(() => list()) : list())

  // Loaded here, since every pick pays for an import at the top.
  const { createHash } = await import("node:crypto")
  // True when `text` is what git stored under `id`.
  const isBlob = (text: Buffer, id: string) =>
    createHash(id.length === 40 ? "sha1" : "sha256")
      .update(`blob ${text.length}\0`)
      .update(text)
      .digest("hex") === id

  // Read every file before the first link is made, so no path here goes through a link.
  const links: Link[] = []
  for (const entry of stdout.split("\0")) {
    const [, id, name] = entry.match(/^120000 (\w+) 0\t([^]+)$/) ?? []
    if (!id || !name) continue
    const file = path.join(repoDir, name)
    if (!(await fs.promises.lstat(file).catch(() => null))?.isFile()) continue
    const text = await fs.promises.readFile(file)
    if (isBlob(text, id)) links.push([name, file, text])
  }

  const trimmed = picked.replace(/\/+$/, "")
  const pick = trimmed && `${trimmed}/`
  const make = async ([name, file, text]: Link, type: "dir" | "file") => {
    const target = text.toString()
    await fs.promises.rm(file)
    try {
      await fs.promises.symlink(target, file, type)
      return true
    } catch (err: any) {
      await fs.promises.writeFile(file, text)
      // Say so for a link in the pick, and for one on the way to it.
      if (`${name}/`.startsWith(pick) || pick.startsWith(`${name}/`))
        console.warn(yellow(`  Warning: symlink ${name} stays a text file: ${err.code}`))
      return false
    }
  }

  const made: Link[] = []
  for (const link of links) if (await make(link, "file")) made.push(link)
  // A link can lead through another one, so find every folder before a link changes.
  const folders = made.filter(([, file]) => linkType(repoDir, file) === "dir")
  for (const link of folders) await make(link, "dir")
}
