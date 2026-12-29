#!/usr/bin/env node
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

import spawn from "@/external/nano-spawn"
import { spinner } from "@/external/yocto-spinner"
import { bold, cyan, green, red, yellow } from "@/external/yoctocolors"
import { activeTempPaths } from "@/utils/cleanup"
import { cloneAction } from "@/utils/clone-action"
import { clearLinks, copyTree, createCopyContext, makeLinks } from "@/utils/copy-dir"
import { initGitRepo } from "@/utils/init-git-repo"
import { type TreeEntry, interactivePicker } from "@/utils/interactive-picker"
import { NO_BARE_REPO } from "@/utils/no-bare-repo"
import { parseTimeString } from "@/utils/parse-time-string"
import { OUTSIDE_MESSAGE, isUnreadable, linkType, resolveInside } from "@/utils/resolve-inside"
import { cloneShallowOrFull, reanchorIfPathMissing } from "@/utils/resolve-ref"
import { tempName } from "@/utils/temp-name"
import { configFromUrl } from "@/utils/transform-url"
import { notifyUpdate, scheduleUpdateCheck } from "@/utils/update-notifier"
import { useConfig } from "@/utils/use-config"
import { name, version } from "~/package.json"

const terminalLink = (text: string, url: string) => `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`

const helpMessage = `
With ${bold(`${terminalLink("GitPick", "https://github.com/nrjdalal/gitpick")}`)} clone specific directories or files from GitHub, GitLab, Bitbucket and Codeberg!

  $ gitpick ${yellow("<url>")} ${green("[target]")} ${cyan("[options]")}

${bold("Hint:")}
  [target] and [options] are optional and if not specified,
  GitPick fallbacks to the default behavior of \`git clone\`
  A \`.gitpickignore\` at the root of the picked path excludes matching paths from the copy

${bold("Arguments:")}
  ${yellow("url")}                GitHub/GitLab/Bitbucket/Codeberg URL with path to file/folder/repository
  ${green("target")}             Directory to clone into (optional)

${bold("Options:")}
  ${cyan("-i, --interactive")}   Browse and pick files/folders interactively
  ${cyan("-b, --branch")}        Branch/SHA to clone
  ${cyan("-o, --overwrite")}     Skip overwrite prompt
  ${cyan("-r, --recursive")}     Clone submodules
  ${cyan("    --fast")}          Fetch via archive/raw HTTP instead of git clone
                      (faster; or set GITPICK_FAST=1)
  ${cyan("-q, --quiet")}         Suppress all output except errors
  ${cyan("-n, --dry-run")}       Show what would be cloned without cloning
  ${cyan("-w, --watch [time]")}  Watch the repository and sync every [time]
                      (e.g. 1h, 30m, 15s)
  ${cyan("    --init")}          Initialize the cloned output as a new git repository
  ${cyan("    --auto-commit")}   Commit with message "chore: gitpick'ed" (implies --init)
  ${cyan("    --commit <msg>")}  Commit with <msg> (implies --init)
  ${cyan("    --tree")}          List copied files as a tree
  ${cyan("    --verbose")}       Show detailed clone information
  ${cyan("-h, --help")}          display help for command
  ${cyan("-v, --version")}       display the version number

${bold("Examples:")}
  $ gitpick <url>
  $ gitpick <url> [target]
  $ gitpick <url> [target] -b [branch/SHA]
  $ gitpick <url> [target] -w [time]
  $ gitpick <url> [target] -b [branch/SHA] -w [time]
  $ gitpick <url> --dry-run
  $ gitpick https://gitlab.com/owner/repo
  $ gitpick https://bitbucket.org/owner/repo
  $ gitpick https://codeberg.org/owner/repo

🚀 More awesome tools at ${cyan("https://github.com/nrjdalal")}`

const displayPath = (targetPath: string) => {
  const cwd = process.cwd()
  const home = os.homedir()
  const sep = path.sep
  if (targetPath === cwd) return "."
  if (targetPath.startsWith(cwd + sep))
    return "./" + path.relative(cwd, targetPath).replaceAll(sep, "/")
  if (targetPath.startsWith(home + sep))
    return "~/" + path.relative(home, targetPath).replaceAll(sep, "/")
  return targetPath
}

const printTree = async (dir: string, prefix = "", root = dir) => {
  const entries = (await fs.promises.readdir(dir, { withFileTypes: true }))
    .filter((e) => e.name !== ".git")
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    const last = i === entries.length - 1
    const connector = last ? "└── " : "├── "
    const entryPath = path.join(dir, entry.name)

    if (entry.isSymbolicLink()) {
      const linkTarget = await fs.promises.readlink(entryPath)
      const resolvedIsDir = linkType(root, entryPath) === "dir"
      process.stdout.write(
        `${prefix}${connector}${yellow(entry.name)} -> ${resolvedIsDir ? cyan(linkTarget) : linkTarget}\n`,
      )
    } else if (entry.isDirectory()) {
      process.stdout.write(`${prefix}${connector}${cyan(entry.name)}\n`)
      await printTree(entryPath, `${prefix}${last ? "    " : "│   "}`, root)
    } else {
      process.stdout.write(`${prefix}${connector}${entry.name}\n`)
    }
  }
}

const parse: typeof parseArgs = (config) => {
  try {
    return parseArgs(config)
  } catch (err: any) {
    throw new Error(`Error parsing arguments: ${err.message}`)
  }
}

// Copy each picked path from `srcRoot` into `destRoot`, honoring the ignore
// matcher, and return the exact copied file paths (relative to destRoot) so a
// subsequent commit stages only what was cloned - never a pre-existing target
// directory's own files. `preserveSymlinks` keeps symlinks as-is (local picks);
// otherwise they're followed (remote picks), when they stay in the repo.
const copySelected = async (
  selected: string[],
  srcRoot: string,
  destRoot: string,
  ignoreCtx: ReturnType<typeof createCopyContext>,
  preserveSymlinks: boolean,
): Promise<string[]> => {
  const copied: string[] = []
  for (const sel of selected) {
    const src = path.join(srcRoot, sel)
    const dest = path.join(destRoot, sel)
    if (!preserveSymlinks && !resolveInside(ignoreCtx.repoRoot, src)) {
      console.log(yellow(`  Warning: skipped ${sel}, it leads outside the repo`))
      continue
    }
    const st = await (preserveSymlinks ? fs.promises.lstat : fs.promises.stat)(src).catch(
      () => null,
    )
    if (!st) continue

    const rel = path.relative(ignoreCtx.srcRoot, src)
    if (rel === ".gitpickignore") continue
    if (ignoreCtx.matcher?.ignores(rel, st.isDirectory())) continue

    const isLink = preserveSymlinks && st.isSymbolicLink()
    await clearLinks(destRoot, isLink ? path.dirname(sel) : sel)
    await fs.promises.mkdir(path.dirname(dest), { recursive: true })
    if (isLink) {
      // A folder of the user is not replaced by a link.
      if ((await fs.promises.lstat(dest).catch(() => null))?.isDirectory())
        console.warn(yellow(`  Warning: failed to copy symlink ${sel}: a folder has its name`))
      else ignoreCtx.links.push([src, dest])
    } else if (st.isDirectory()) {
      // Stage the exact cloned files (not the dir), so pre-existing files
      // already under this directory aren't swept into the commit.
      copied.push(...(await copyTree(src, dest, destRoot, ignoreCtx)))
    } else {
      await fs.promises.copyFile(src, dest)
      copied.push(sel)
    }
  }
  await makeLinks(destRoot, copied, ignoreCtx)
  return copied
}

const fail = (err: unknown) => {
  if (err instanceof Error) {
    console.log(bold(`\n${red("Error: ")}`) + err.message)
  } else {
    console.log(bold(`${red("\nUnexpected Error: ")}`) + JSON.stringify(err, null, 2))
  }
  process.exit(1)
}

const main = async () => {
  scheduleUpdateCheck()

  try {
    const { positionals, values } = parse({
      allowPositionals: true,
      options: {
        branch: { type: "string", short: "b" },
        commit: { type: "string" },
        "auto-commit": { type: "boolean" },
        "dry-run": { type: "boolean", short: "n" },
        fast: { type: "boolean" },
        force: { type: "boolean", short: "f" },
        help: { type: "boolean", short: "h" },
        init: { type: "boolean" },
        interactive: { type: "boolean", short: "i" },
        quiet: { type: "boolean", short: "q" },
        tree: { type: "boolean" },
        verbose: { type: "boolean" },
        overwrite: { type: "boolean", short: "o" },
        recursive: { type: "boolean", short: "r" },
        version: { type: "boolean", short: "v" },
        watch: { type: "string", short: "w" },
      },
    })

    if (!positionals.length) {
      if (values.version) {
        console.log(`\n${name}@${version}`)
        process.exit(0)
      }

      // `gitpick -i` with no args - browse cwd
      if (values.interactive) {
        positionals.push(".")
      } else {
        if (await useConfig()) process.exit(0)

        console.log(helpMessage)
        process.exit(0)
      }
    }

    if (positionals[0] === "clone") {
      positionals.shift()
    }

    let [url, target] = positionals

    // The archive/raw fast paths are opt-in: default behavior is a git clone,
    // so existing/enterprise picks are byte-for-byte unchanged. `--fast` (or
    // GITPICK_FAST=1 for fleet-wide opt-in) trades a git checkout's semantics
    // (.gitattributes export-ignore, core.autocrlf) for the archive/raw speed.
    const envFast = ["1", "true", "yes"].includes((process.env.GITPICK_FAST ?? "").toLowerCase())

    const options = {
      branch: values.branch,
      commit: values.commit,
      autoCommit: values["auto-commit"],
      dryRun: values["dry-run"],
      fast: Boolean(values.fast) || envFast,
      force: values.force,
      init: values.init,
      interactive: values.interactive,
      quiet: values.quiet,
      tree: values.tree,
      verbose: values.verbose,
      overwrite: values.overwrite,
      recursive: values.recursive,
      watch: values.watch,
    }

    // Local directory interactive mode - detect local paths or
    // non-URL-like positionals when -i is set (e.g. `gitpick -i target`)
    const isLocalPath =
      url === "." ||
      url.startsWith("./") ||
      url.startsWith("../") ||
      url.startsWith("/") ||
      url.startsWith("~/") ||
      (options.interactive &&
        !url.includes("/") &&
        !url.startsWith("http") &&
        !url.startsWith("git@"))

    if (isLocalPath && options.interactive) {
      // Single positional that doesn't exist - treat as target (e.g. `gitpick -i hello`)
      // Only when no explicit target is given; with two args, a missing source is an error
      if (
        !fs.existsSync(path.resolve(url.startsWith("~/") ? url.replace("~", os.homedir()) : url))
      ) {
        if (target) {
          throw new Error(`Directory not found: ${url}`)
        }
        target = url
        url = "."
      }
      if (!process.stdout.isTTY) {
        throw new Error("Interactive mode requires a TTY")
      }

      const resolvedSource = path.resolve(
        url.startsWith("~/") ? url.replace("~", os.homedir()) : url,
      )

      if (!fs.existsSync(resolvedSource)) {
        throw new Error(`Directory not found: ${url}`)
      }
      if (!fs.statSync(resolvedSource).isDirectory()) {
        throw new Error(`Not a directory: ${url}`)
      }

      const targetDir = target ? path.resolve(target) : null

      const entries: TreeEntry[] = []

      // Try git ls-files first (respects .gitignore). `core.fsmonitor` in a repo's
      // settings can name a program, and a list of files does not need it.
      let usedGit = false
      try {
        const result = await spawn(
          "git",
          [
            ...NO_BARE_REPO,
            "-c",
            "core.fsmonitor=false",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
          ],
          {
            cwd: resolvedSource,
          },
        )
        const files = result.stdout.trim().split("\n").filter(Boolean)
        for (const file of files) {
          const parts = file.split("/")
          // Add parent directories
          for (let i = 1; i < parts.length; i++) {
            const dirPath = parts.slice(0, i).join("/")
            if (!entries.some((e) => e.path === dirPath)) {
              entries.push({ path: dirPath, type: "tree" })
            }
          }
          const filePath = path.join(resolvedSource, file)
          try {
            const stat = await fs.promises.lstat(filePath)
            if (stat.isSymbolicLink()) {
              const linkTarget = await fs.promises.readlink(filePath)
              const resolvedIsDir = linkType(resolvedSource, filePath) === "dir"
              entries.push({
                path: file,
                type: "symlink",
                linkTarget: resolvedIsDir ? linkTarget + "/" : linkTarget,
              })
            } else {
              entries.push({ path: file, type: "blob", size: stat.size })
            }
          } catch {}
        }
        usedGit = true
      } catch {}

      // Fallback: walk directory manually (skip .git only)
      if (!usedGit) {
        async function walkLocal(dir: string, rel: string) {
          let items
          try {
            items = await fs.promises.readdir(dir, { withFileTypes: true })
          } catch {
            return
          }
          for (const item of items) {
            if (item.name === ".git" || isUnreadable(item.name)) continue
            const itemRel = rel ? `${rel}/${item.name}` : item.name
            const itemPath = path.join(dir, item.name)
            if (item.isSymbolicLink()) {
              const linkTarget = await fs.promises.readlink(itemPath)
              const resolvedIsDir = linkType(resolvedSource, itemPath) === "dir"
              entries.push({
                path: itemRel,
                type: "symlink",
                linkTarget: resolvedIsDir ? linkTarget + "/" : linkTarget,
              })
            } else if (item.isDirectory()) {
              entries.push({ path: itemRel, type: "tree" })
              await walkLocal(itemPath, itemRel)
            } else {
              try {
                const stat = await fs.promises.stat(itemPath)
                entries.push({ path: itemRel, type: "blob", size: stat.size })
              } catch {}
            }
          }
        }
        await walkLocal(resolvedSource, "")
      }

      if (!entries.length) {
        console.log(yellow("\nDirectory is empty."))
        process.exit(0)
      }

      const selected = await interactivePicker(
        entries,
        `${displayPath(resolvedSource)}`,
        resolvedSource,
      )

      if (!selected.length) {
        console.log("\nNo files selected.")
        process.exit(0)
      }

      if (options.dryRun) {
        console.log(
          `\n${green("✔")} Would pick ${selected.length} path${selected.length !== 1 ? "s" : ""}:`,
        )
        for (const sel of selected) console.log(`  ${sel}`)
        console.log()
        process.exit(0)
      }

      if (!targetDir) {
        // No target - just list selected paths
        console.log(
          `\n${green("✔")} Selected ${selected.length} path${selected.length !== 1 ? "s" : ""}:`,
        )
        for (const sel of selected) console.log(`  ${sel}`)
        console.log()
        process.exit(0)
      }

      // A link can give the same folder a second path.
      // The part of a path that does not exist yet stays as it is.
      const real = async (at: string): Promise<string> => {
        const parent = path.dirname(at)
        try {
          return await fs.promises.realpath(at)
        } catch {
          return parent === at ? at : path.join(await real(parent), path.basename(at))
        }
      }
      for (const [from, to] of [
        [resolvedSource, targetDir],
        [await real(resolvedSource), await real(targetDir)],
      ]) {
        if (from === to) {
          throw new Error("Source and target directories are the same")
        }
        if (to.startsWith(from + path.sep)) {
          throw new Error("Target directory is inside the source directory")
        }
      }

      console.log(
        `\n${green("✔")} Picking ${selected.length} selected path${selected.length !== 1 ? "s" : ""}...`,
      )

      options.overwrite = options.overwrite || options.force
      if (fs.existsSync(targetDir) && !options.overwrite) {
        if ((await fs.promises.readdir(targetDir)).length) {
          console.log(
            `${yellow(`\nWarning: The target directory exists at ${green(target!)} and is not empty. Use ${cyan("-f")} or ${cyan("-o")} to overwrite.`)}`,
          )
          process.exit(1)
        }
      }

      await fs.promises.mkdir(targetDir, { recursive: true })

      // Anchor `.gitpickignore` at the picked root so it applies uniformly to
      // every selection, matching the whole-tree copy path.
      const ignoreCtx = createCopyContext(resolvedSource)
      const copied = await copySelected(selected, resolvedSource, targetDir, ignoreCtx, true)

      console.log(
        green(
          `✔ Copied ${copied.length} file${copied.length !== 1 ? "s" : ""} to ${displayPath(targetDir)}`,
        ),
      )
      await initGitRepo(targetDir, options, copied)
      if (options.tree) {
        process.stdout.write(`\n${bold(cyan(displayPath(targetDir)))}\n`)
        await printTree(targetDir)
        process.stdout.write("\n")
      }
      process.exit(0)
    }

    const silent = Boolean(options.tree || options.quiet)

    if (!silent) {
      console.log(
        `\nWith ${bold(`${terminalLink("GitPick", "https://github.com/nrjdalal/gitpick")}`)} clone specific files, folders, branches,\ncommits and much more from GitHub, GitLab, Bitbucket and Codeberg!`,
      )
    }

    const config = await configFromUrl(url, {
      branch: options.branch,
      target,
    })

    // GitPick chose the last name of the target itself, so a link by that name is
    // replaced. A target that the user typed can be a link.
    let ownName = !target

    if (config.type === "blob") {
      // Splitting on "/" drops the leading empty segment of a POSIX-absolute
      // path, so remember it and restore it below - otherwise "/abs/out.txt"
      // would be rebuilt as the cwd-relative "abs/out.txt".
      const absolute = config.target.startsWith("/")
      const parts = config.target.split(/[/\\]/).filter((part) => part !== "")
      // `lastPart` is undefined for an all-separator target (e.g. "/" or "\\");
      // the optional chain falls through to the else branch (use the source
      // basename) instead of throwing on `.includes`.
      let lastPart = parts[parts.length - 1]
      if (lastPart !== "." && lastPart !== ".." && lastPart?.includes(".")) {
        parts.pop()
      } else {
        lastPart = config.path.split("/").pop() || lastPart
        ownName = true
      }
      config.target = (absolute ? "/" : "") + [...parts, lastPart].join("/")
    }

    if (!silent) {
      console.info(
        `\n${green("✔")} ${config.owner}/${config.repository} ${cyan(config.type + ":" + config.branch)} ${
          config.type === "repository"
            ? `> ${green(config.target)}`
            : `${!config.path.length ? ">" : yellow(config.path) + " >"} ${green(config.target)}`
        }`,
      )
    }

    const targetPath = path.resolve(config.target)

    const renderTree = async (clonedPath: string) => {
      if (fs.statSync(clonedPath).isDirectory()) {
        process.stdout.write(`${bold(cyan(displayPath(targetPath)))}\n`)
        await printTree(clonedPath)
      } else {
        process.stdout.write(`${bold(cyan(displayPath(path.dirname(targetPath))))}\n`)
        process.stdout.write(`└── ${path.basename(targetPath)}\n`)
      }
      process.stdout.write("\n")
    }

    if (options.interactive) {
      if (!process.stdout.isTTY) {
        throw new Error("Interactive mode requires a TTY")
      }

      options.overwrite = options.overwrite || options.force

      // Shallow clone to temp first
      const tempDir = path.resolve(os.tmpdir(), tempName("gitpick-interactive-"))
      activeTempPaths.add(tempDir)
      const repoUrl = `https://${config.token ? config.token + "@" : ""}${config.host}/${config.owner}/${config.repository}.git`

      const s = spinner()
      // `success()` no-ops when the spinner never started, so gating the start
      // alone keeps -q/--tree silent.
      if (!silent) s.start(`Fetching ${config.owner}/${config.repository}...`)

      const strategy = await cloneShallowOrFull(repoUrl, tempDir, config, options.recursive)
      // A tag can shadow a longer branch on the successful path; re-anchor if the
      // optimistically-guessed sub-path is absent (no-op when it exists).
      await reanchorIfPathMissing(repoUrl, tempDir, config, options.recursive, strategy)

      // Walk local tree to build entries (scoped to config.path if set)
      const walkRoot = resolveInside(tempDir, path.join(tempDir, config.path))
      if (!walkRoot) {
        await fs.promises.rm(tempDir, { recursive: true, force: true })
        throw new Error(OUTSIDE_MESSAGE)
      }

      // A single-file pick has nothing to browse, and reading it as a directory
      // is what threw ENOTDIR. Only the checkout can tell: bitbucket/codeberg
      // `src/` URLs name files and folders alike, so `tree:` is no proof either.
      if (!(await fs.promises.stat(walkRoot)).isDirectory()) {
        s.success(`Fetched ${config.owner}/${config.repository} (1 entry)`)
        if (!silent) {
          console.log(
            yellow(
              `\nNote: ${config.path} is a single file - ${cyan("-i")} has nothing to browse.`,
            ),
          )
        }

        if (options.dryRun) {
          if (options.tree) await renderTree(walkRoot)
          await fs.promises.rm(tempDir, { recursive: true, force: true })
          if (!silent) console.log()
          notifyUpdate(version, silent)
          process.exit(0)
        }

        if (fs.existsSync(targetPath) && !options.overwrite) {
          await fs.promises.rm(tempDir, { recursive: true, force: true })
          console.log(
            `${yellow(`\nWarning: The target file exists at ${green(config.target)}. Use ${cyan("-f")} or ${cyan("-o")} to overwrite.`)}`,
          )
          process.exit(1)
        }

        await clearLinks(path.dirname(targetPath), path.basename(targetPath))
        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true })
        await fs.promises.copyFile(walkRoot, targetPath)
        await fs.promises.rm(tempDir, { recursive: true, force: true })

        if (!silent) console.log(green(`✔ Copied 1 file to ${displayPath(targetPath)}`))
        await initGitRepo(targetPath, options, [path.basename(targetPath)])
        if (options.tree) await renderTree(targetPath)
        notifyUpdate(version, silent)
        process.exit(0)
      }

      const entries: TreeEntry[] = []
      async function walkDir(dir: string, rel: string) {
        const items = await fs.promises.readdir(dir, { withFileTypes: true })
        for (const item of items) {
          if (item.name === ".git" || isUnreadable(item.name)) continue
          const itemRel = rel ? `${rel}/${item.name}` : item.name
          const itemPath = path.join(dir, item.name)
          if (item.isSymbolicLink()) {
            const linkTarget = await fs.promises.readlink(itemPath)
            const resolvedIsDir = linkType(tempDir, itemPath) === "dir"
            entries.push({
              path: itemRel,
              type: "symlink",
              linkTarget: resolvedIsDir ? linkTarget + "/" : linkTarget,
            })
          } else if (item.isDirectory()) {
            entries.push({ path: itemRel, type: "tree" })
            await walkDir(itemPath, itemRel)
          } else {
            const stat = await fs.promises.stat(itemPath)
            entries.push({ path: itemRel, type: "blob", size: stat.size })
          }
        }
      }
      await walkDir(walkRoot, "")

      s.success(`Fetched ${config.owner}/${config.repository} (${entries.length} entries)`)

      if (!entries.length) {
        await fs.promises.rm(tempDir, { recursive: true, force: true })
        console.log(yellow("\nRepository has no files."))
        process.exit(0)
      }

      const selected = await interactivePicker(
        entries,
        `${config.owner}/${config.repository} ${cyan("repository:" + config.branch)} > ${green(config.target)}`,
        walkRoot,
        tempDir,
      )

      if (!selected.length) {
        await fs.promises.rm(tempDir, { recursive: true, force: true })
        console.log("\nNo files selected.")
        process.exit(0)
      }

      // Dry run - just show what would be picked
      if (options.dryRun) {
        console.log(
          `\n${green("✔")} Would pick ${selected.length} path${selected.length !== 1 ? "s" : ""}:`,
        )
        for (const sel of selected) console.log(`  ${sel}`)
        await fs.promises.rm(tempDir, { recursive: true, force: true })
        console.log()
        notifyUpdate(version, false)
        process.exit(0)
      }

      console.log(
        `\n${green("✔")} Picking ${selected.length} selected path${selected.length !== 1 ? "s" : ""}...`,
      )

      // Overwrite guard
      if (fs.existsSync(targetPath) && !options.overwrite) {
        if ((await fs.promises.readdir(targetPath)).length) {
          await fs.promises.rm(tempDir, { recursive: true, force: true })
          console.log(
            `${yellow(`\nWarning: The target directory exists at ${green(config.target)} and is not empty. Use ${cyan("-f")} or ${cyan("-o")} to overwrite.`)}`,
          )
          process.exit(1)
        }
      }

      if (ownName) await clearLinks(path.dirname(targetPath), path.basename(targetPath))
      await fs.promises.mkdir(targetPath, { recursive: true })

      // Anchor `.gitpickignore` at the picked root (`walkRoot` = the repo root,
      // or `config.path` when set) so it applies uniformly to every selection,
      // matching the whole-tree copy path.
      const ignoreCtx = createCopyContext(walkRoot, tempDir)
      const copied = await copySelected(selected, walkRoot, targetPath, ignoreCtx, false)

      await fs.promises.rm(tempDir, { recursive: true, force: true })

      console.log(
        green(
          `✔ Copied ${copied.length} file${copied.length !== 1 ? "s" : ""} to ${displayPath(targetPath)}`,
        ),
      )
      await initGitRepo(targetPath, options, copied)
      if (options.tree) {
        process.stdout.write(`\n${bold(cyan(displayPath(targetPath)))}\n`)
        await printTree(targetPath)
        process.stdout.write("\n")
      }
      notifyUpdate(version, false)
      process.exit(0)
    }

    if (options.dryRun) {
      if (options.tree) {
        const tempTarget = path.resolve(os.tmpdir(), tempName("gitpick-dry-"))
        try {
          await cloneAction(config, options, tempTarget)
          await renderTree(tempTarget)
        } finally {
          await fs.promises.rm(tempTarget, { recursive: true, force: true })
        }
      }
      if (!silent) console.log()
      notifyUpdate(version, silent)
      process.exit(0)
    }
    options.overwrite = options.overwrite || options.force
    if (options.watch) options.overwrite = true

    if (fs.existsSync(targetPath) && !options.overwrite) {
      if (config.type === "blob") {
        console.log(
          `${yellow(`\nWarning: The target file exists at ${green(config.target)}. Use ${cyan("-f")} or ${cyan("-o")} to overwrite.`)}`,
        )
        process.exit(1)
      }
      if ((await fs.promises.readdir(targetPath)).length) {
        console.log(
          `${yellow(`\nWarning: The target directory exists at ${green(config.target)} and is not empty. Use ${cyan("-f")} or ${cyan("-o")} to overwrite.`)}`,
        )
        process.exit(1)
      }
    }

    if (options.watch) {
      if (!silent)
        console.log(`\n👀 Watching every ${parseTimeString(options.watch) / 1000 + "s"}\n`)
      const { files } = await cloneAction(config, options, targetPath, ownName)
      // Initialize/commit once, on the first tick only - later ticks just resync.
      await initGitRepo(targetPath, options, files)
      if (options.tree) await renderTree(targetPath)
      const watchInterval = parseTimeString(options.watch)
      let running = false
      setInterval(async () => {
        // A sync that is still running keeps the next one from starting.
        if (running) return
        running = true
        try {
          await cloneAction(config, options, targetPath, ownName)
          if (options.tree) await renderTree(targetPath)
        } catch (err) {
          fail(err)
        } finally {
          running = false
        }
      }, watchInterval)
    } else {
      const { files } = await cloneAction(config, options, targetPath, ownName)
      await initGitRepo(targetPath, options, files)
      if (options.tree) await renderTree(targetPath)
      notifyUpdate(version, silent)
      process.exit(0)
    }
  } catch (err) {
    fail(err)
  }
}

main()
