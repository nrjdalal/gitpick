import fs from "node:fs"
import path from "node:path"

import { yellow } from "@/external/yoctocolors"
import { isGitName } from "@/utils/git-name"
import { type IgnoreMatcher, loadIgnore } from "@/utils/gitpick-ignore"
import { isUnreadable, linkType } from "@/utils/resolve-inside"

export type CopyContext = {
  matcher: IgnoreMatcher | null
  srcRoot: string
  repoRoot: string
  links: [src: string, dest: string][]
  ownSrc?: boolean
}

// Anchor a `.gitpickignore` matcher at `root` so paths are excluded relative
// to it. Callers that copy several picks under one root build this once and
// thread it into each copyTree call (and their own top-level file handling) so
// a single root-level ignore file governs every copy the same way. `repoRoot` is
// the folder no link is followed out of, when that is wider than `root`. A caller
// whose `root` is GitPick's own temp folder can set `ownSrc`, see copyTree.
export const createCopyContext = (root: string, repoRoot: string = root): CopyContext => ({
  matcher: loadIgnore(root, repoRoot),
  srcRoot: root,
  repoRoot,
  links: [],
})

// Clear the way for a file or a folder at `rel` in the target `root`: a link by the
// name of any part of `rel` goes, and what it leads to stays as it is. `root` itself
// can be a link.
export const clearLinks = async (root: string, rel: string) => {
  let at = root
  for (const part of path.normalize(rel).split(path.sep)) {
    at = path.join(at, part)
    const stat = await fs.promises.lstat(at).catch(() => null)
    if (at !== root && stat?.isSymbolicLink()) await fs.promises.rm(at, { force: true })
  }
}

// Copy the files and folders of `src`, and leave its links to makeLinks.
export const copyTree = async (
  src: string,
  dest: string,
  base: string,
  context: CopyContext,
): Promise<string[]> => {
  const entries = (await fs.promises.readdir(src, { withFileTypes: true })).filter((entry) => {
    if (isGitName(entry.name)) return false
    const rel = path.relative(context.srcRoot, path.join(src, entry.name))
    if (rel === ".gitpickignore") return false
    if (context.matcher?.ignores(rel, entry.isDirectory())) return false
    if (!isUnreadable(entry.name)) return true
    console.warn(yellow(`  Warning: skipped ${rel}, its name is not valid UTF-8`))
    return false
  })
  await fs.promises.mkdir(dest, { recursive: true })

  // The links that stand in the target. One by the name of an entry goes now, but only
  // for `ownSrc`: any other `src` can be `dest` by another path, and its links are still
  // to be read. A link that stays can be in the way by a name in other letter case.
  const older = new Set<string>()
  for (const entry of await fs.promises.readdir(dest, { withFileTypes: true }))
    if (entry.isSymbolicLink()) older.add(entry.name)
  if (context.ownSrc)
    for (const { name } of entries) if (older.delete(name)) await clearLinks(dest, name)

  const files: string[] = []
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name)
    const destPath = path.join(dest, entry.name)
    if (older.size && !entry.isSymbolicLink()) await clearLinks(dest, entry.name)

    if (entry.isDirectory()) {
      files.push(...(await copyTree(srcPath, destPath, base, context)))
    } else if (entry.isSymbolicLink()) {
      context.links.push([srcPath, destPath])
    } else {
      await fs.promises.copyFile(srcPath, destPath)
      files.push(path.relative(base, destPath))
    }
  }

  return files
}

const fileId = async (at: string) => {
  const { dev, ino } = await fs.promises.lstat(at, { bigint: true })
  return `${dev}:${ino}`
}

// The files of a pick and every folder of it, by the disk's own numbers.
const fileIds = async (base: string, files: string[], links: CopyContext["links"]) => {
  const paths = new Set<string>()
  for (const file of [
    ...files,
    ...links.map(([, dest]) => path.dirname(path.relative(base, dest))),
  ])
    for (let at = file; at !== "." && !paths.has(at); at = path.dirname(at)) paths.add(at)
  return new Set(await Promise.all([...paths].map((at) => fileId(path.join(base, at)))))
}

// Make the links of the pick when its `files` are in place, and add them to the
// list. A link replaces an older entry, but nothing this pick wrote: on a disk that
// does not tell letter case apart, the name "a" can be taken by the pick's "A".
export const makeLinks = async (base: string, files: string[], context: CopyContext) => {
  let own: Set<string> | undefined

  for (const [src, dest] of context.links) {
    const rel = path.relative(base, dest)
    const link = await fs.promises.readlink(src)
    const type = linkType(context.repoRoot, src)
    try {
      try {
        await fs.promises.symlink(link, dest, type)
      } catch (err: any) {
        if (err.code !== "EEXIST") throw err
        own ??= await fileIds(base, files, context.links)
        if (own.has(await fileId(dest))) {
          console.warn(yellow(`  Warning: skipped symlink ${rel}, its name is taken`))
          continue
        }
        await fs.promises.rm(dest, { force: true, recursive: true })
        await fs.promises.symlink(link, dest, type)
      }
      own?.add(await fileId(dest))
      files.push(rel)
    } catch (err: any) {
      // A target on a symlink-hostile mount (e.g. a /mnt DrvFs path) can reject
      // symlink(); warn and skip rather than aborting the whole pick. A full disk
      // or a missing right still fails it. stderr keeps --tree output clean.
      if (["EACCES", "ENOSPC"].includes(err.code)) throw err
      console.warn(yellow(`  Warning: failed to copy symlink ${rel}: ${err.message}`))
    }
  }
}

export const copyDir = async (src: string, dest: string, ctx?: CopyContext): Promise<string[]> => {
  // Load `<src>/.gitpickignore` once for the whole copy.
  const context: CopyContext = ctx ?? createCopyContext(src)
  const files = await copyTree(src, dest, dest, context)
  await makeLinks(dest, files, context)
  return files
}
