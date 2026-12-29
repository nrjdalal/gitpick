import fs from "node:fs"
import path from "node:path"

const onDisk = async (at: string) => {
  const stat = await fs.promises.lstat(at).catch(() => null)
  return !!stat && !stat.isDirectory()
}

// On Windows, the full path of a program named without one, or null. It looks in the
// absolute folders of PATH alone, never in the working folder. A program in any of
// them comes before a script such as `git.cmd`. Other systems do this by themselves,
// so there the name stays as it is.
export const findProgram = async (
  name: string,
  PATH: string,
  platform: string,
  isFile = onDisk,
): Promise<string | null> => {
  if (platform !== "win32" || /[\\/]/.test(name)) return name
  // An entry can be in quotes, and hold a ";" then.
  const folders = (PATH.match(/(?:"[^"]*"|[^;"])+/g) ?? [])
    .map((entry) => entry.replaceAll('"', ""))
    .filter((entry) => /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(entry))
  for (const extensions of [
    [".com", ".exe"],
    [".bat", ".cmd"],
  ])
    for (const folder of folders)
      for (const extension of extensions) {
        const at = path.win32.join(folder, name + extension)
        if (await isFile(at)) return at
      }
  return null
}
