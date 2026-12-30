import fs from "node:fs"
import path from "node:path"

import { isGitName } from "@/utils/git-name"

const MAX_LINKS = 40

export const OUTSIDE_MESSAGE = "This link leads outside the repo"

// True for a name that is not valid UTF-8. Node gives U+FFFD in place of the bytes
// it cannot read, and that string is the name of another file.
export const isUnreadable = (name: string) => name.includes("\ufffd")

// Where `target`, a path under `root`, leads once each link on the way is
// followed, or null when one leaves `root`. Each link is judged by its text. An
// absolute target counts as outside, by the rules of the system that runs it
// (`sep`), and so does a name that git keeps for itself or that is unreadable.
export const resolveInside = (
  root: string,
  target: string,
  sep: string = path.sep,
): string | null => {
  const windows = sep === "\\"
  const separator = windows ? /[\\/]/ : /\//
  const outside = windows ? /^[\\/]|:/ : /^\//
  const left = path.relative(root, target).split(separator)
  const done: string[] = []
  let links = 0

  while (left.length) {
    const part = left.shift()!
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (!done.pop()) return null
      continue
    }
    if (isGitName(part) || isUnreadable(part)) return null
    let link: string | null = null
    try {
      const at = path.join(root, ...done, part)
      if (fs.lstatSync(at).isSymbolicLink()) link = fs.readlinkSync(at)
    } catch (err: any) {
      // A missing part stays in the path, for the caller's own error.
      if (!["ENOENT", "ENOTDIR"].includes(err.code)) return null
    }
    if (link === null) {
      done.push(part)
      continue
    }
    if (++links > MAX_LINKS || outside.test(link)) return null
    // Windows works out a ".." on the text of the target, before it follows it.
    left.unshift(...(windows ? path.win32.normalize(link) : link).split(separator))
  }

  return path.join(root, ...done)
}

// The type symlink() takes on Windows: "dir" for a link to a folder in `root`,
// "file" for the rest.
export const linkType = (root: string, link: string): "dir" | "file" => {
  try {
    if (fs.lstatSync(resolveInside(root, link) ?? "").isDirectory()) return "dir"
  } catch {}
  return "file"
}
