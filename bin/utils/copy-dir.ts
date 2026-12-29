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
}

// Anchor a `.gitpickignore` matcher at `root` so paths are excluded relative
// to it. Callers that copy several picks under one root build this once and
// thread it into each copyDir call (and their own top-level file handling) so
// a single root-level ignore file governs every copy the same way. `repoRoot` is
// the folder no link is followed out of, when that is wider than `root`.
export const createCopyContext = (root: string, repoRoot: string = root): CopyContext => ({
  matcher: loadIgnore(root, repoRoot),
  srcRoot: root,
  repoRoot,
})

export const copyDir = async (
  src: string,
  dest: string,
  relativeTo?: string,
  ctx?: CopyContext,
): Promise<string[]> => {
  const base = relativeTo ?? dest
  // On the top-level call, load `<src>/.gitpickignore` once and thread it down.
  const context: CopyContext = ctx ?? createCopyContext(src)
  const entries = await fs.promises.readdir(src, { withFileTypes: true })
  await fs.promises.mkdir(dest, { recursive: true })

  const files: string[] = []

  for (const entry of entries) {
    if (isGitName(entry.name)) continue
    const srcPath = path.join(src, entry.name)
    const destPath = path.join(dest, entry.name)

    const rel = path.relative(context.srcRoot, srcPath)
    if (rel === ".gitpickignore") continue
    if (context.matcher?.ignores(rel, entry.isDirectory())) continue
    if (isUnreadable(entry.name)) {
      console.warn(yellow(`  Warning: skipped ${rel}, its name is not valid UTF-8`))
      continue
    }

    if (entry.isDirectory()) {
      files.push(...(await copyDir(srcPath, destPath, base, context)))
    } else if (entry.isSymbolicLink()) {
      const link = await fs.promises.readlink(srcPath)
      // remove any existing entry first so symlinks overwrite like copyFile does; symlink() throws EEXIST otherwise
      await fs.promises.rm(destPath, { force: true, recursive: true })
      try {
        await fs.promises.symlink(link, destPath, linkType(context.repoRoot, srcPath))
        files.push(path.relative(base, destPath))
      } catch (err: any) {
        // A target on a symlink-hostile mount (e.g. a /mnt DrvFs path) can reject
        // symlink(); warn and skip rather than aborting the whole pick. A full disk
        // or a missing right still fails it. stderr keeps --tree output clean.
        if (["EACCES", "ENOSPC"].includes(err.code)) throw err
        console.warn(
          yellow(
            `  Warning: failed to copy symlink ${path.relative(base, destPath)}: ${err.message}`,
          ),
        )
      }
    } else {
      await fs.promises.copyFile(srcPath, destPath)
      files.push(path.relative(base, destPath))
    }
  }

  return files
}
