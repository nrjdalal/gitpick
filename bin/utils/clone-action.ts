import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import spawn from "@/external/nano-spawn"
import { spinner } from "@/external/yocto-spinner"
import { cyan, dim } from "@/external/yoctocolors"
import { activeTempPaths } from "@/utils/cleanup"
import { clearLinks, copyDir, createCopyContext } from "@/utils/copy-dir"
import { elapsedSeconds } from "@/utils/elapsed"
import { fetchTarball } from "@/utils/fetch-tarball"
import { NO_BARE_REPO } from "@/utils/no-bare-repo"
import { fetchRawBlob } from "@/utils/raw-blob"
import { OUTSIDE_MESSAGE, resolveInside } from "@/utils/resolve-inside"
import { cloneShallowOrFull, reanchorIfPathMissing } from "@/utils/resolve-ref"
import { tempName } from "@/utils/temp-name"
import type { Host } from "@/utils/transform-url"

const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Human-readable label per clone strategy, shown under --verbose.
const strategyLabel: Record<string, string> = {
  raw: "raw (single GET)",
  tarball: "tarball (stream)",
  shallow: "shallow (depth=1)",
  full: "full (depth=full)",
}

export type CloneResult = {
  files: string[]
  duration: number
  networkTime: number
  copyTime: number
  totalSize: number
  cloneStrategy: string
}

export const cloneAction = async (
  config: {
    token: string
    host: Host
    owner: string
    repository: string
    branch: string
    type: string
    path: string
    refSegments?: string[]
  },
  options: {
    fast?: boolean
    recursive?: boolean
    watch?: string
    quiet?: boolean
    tree?: boolean
    verbose?: boolean
  },
  targetPath: string,
  ownName = false,
): Promise<CloneResult> => {
  const silent = options.tree || options.quiet
  const verbose = options.verbose && !silent

  if (process.platform === "win32") {
    await spawn("git", [...NO_BARE_REPO, "config", "--global", "core.longpaths", "true"])
  }

  const displayUrl = `https://${config.host}/${config.owner}/${config.repository}.git`

  const s = spinner()
  const start = performance.now()

  if (!options.watch && !silent) {
    s.start(
      `Picking ${config.type}${config.type === "repository" ? " without .git" : " from repository"}...`,
    )
  }

  // Shared success reporting for both the fast (raw GET) and clone paths.
  const report = (
    files: string[],
    totalSize: number,
    networkTime: number,
    copyTime: number,
    cloneStrategy: string,
  ): CloneResult => {
    const duration = elapsedSeconds(start)

    if (!silent) {
      if (!options.watch) {
        s.success(
          `Picked ${config.type}${config.type === "repository" ? " without .git" : " from repository"} in ${duration} seconds.`,
        )
      } else console.log("- Synced at " + new Date().toLocaleTimeString())
    }

    if (verbose) {
      console.log(dim(`  clone:    ${strategyLabel[cloneStrategy] ?? cloneStrategy}`))
      console.log(dim(`  from:     ${displayUrl} @ ${cyan(config.branch)}`))
      console.log(dim(`  to:       ${targetPath}`))
      console.log(dim(`  files:    ${files.length} (${formatSize(totalSize)})`))
      console.log(dim(`  network:  ${networkTime}s`))
      console.log(dim(`  copy:     ${copyTime}s`))
      console.log(dim(`  total:    ${duration}s`))
    }

    return { files, duration, networkTime, copyTime, totalSize, cloneStrategy }
  }

  // Fast path (opt-in via --fast / GITPICK_FAST): a single-file (blob/raw) pick
  // needs one raw-endpoint GET, not a whole-tree shallow clone. Any miss
  // (unsupported host, a private repo the raw host won't serve, a slash-branch
  // the optimistic ref guessed wrong, a 4xx/5xx) returns null and falls through
  // to the clone path, so correctness is unchanged.
  if (options.fast && (config.type === "blob" || config.type === "raw")) {
    const raw = await fetchRawBlob(config, targetPath)
    if (raw) {
      return report([path.basename(targetPath)], raw.size, raw.networkTime, raw.copyTime, "raw")
    }
  }

  const repoUrl = `https://${config.token ? config.token + "@" : config.token}${config.host}/${config.owner}/${config.repository}.git`
  const tempDir = path.resolve(os.tmpdir(), tempName(`${config.repository}-`))
  activeTempPaths.add(tempDir)

  // `network:` spans the whole fetch-into-tempDir step: for the tarball path that
  // is download + extraction, for the clone path it is clone + checkout. Both put
  // the CPU/disk of materializing the tree here (not in `copy:`, which times only
  // the final copyDir into the target), so the two strategies stay comparable.
  const networkStart = performance.now()

  // Tarball fast path for folder/repo picks (opt-in via --fast / GITPICK_FAST):
  // download + extract the archive instead of git clone (~2x faster, no git
  // process). Skipped for --recursive (archives carry no submodules). Any miss -
  // a non-2xx, an unsupported entry, or a sub-path the archive didn't contain (a
  // slash-branch the optimistic guess got wrong) - falls back to the clone path,
  // which re-anchors the ref and handles the rest, so behaviour is unchanged on
  // the fallback.
  let cloneStrategy: "tarball" | "shallow" | "full"
  const canTarball =
    options.fast && !options.recursive && (config.type === "tree" || config.type === "repository")
  if (
    canTarball &&
    (await fetchTarball(config, tempDir)) &&
    fs.existsSync(resolveInside(tempDir, path.join(tempDir, config.path)) ?? "")
  ) {
    cloneStrategy = "tarball"
  } else {
    // Discard any partial extraction before handing the temp dir to git.
    await fs.promises.rm(tempDir, { recursive: true, force: true })
    cloneStrategy = await cloneShallowOrFull(repoUrl, tempDir, config, options.recursive)
    // A tag can shadow a longer branch on the successful path; re-anchor if the
    // optimistically-guessed sub-path is absent (no-op when it exists).
    const reStrategy = await reanchorIfPathMissing(
      repoUrl,
      tempDir,
      config,
      options.recursive,
      cloneStrategy,
    )
    if (reStrategy) cloneStrategy = reStrategy
  }

  const networkTime = elapsedSeconds(networkStart)

  const sourcePath = resolveInside(tempDir, path.join(tempDir, config.path))
  if (!sourcePath) {
    await fs.promises.rm(tempDir, { recursive: true, force: true })
    throw new Error(OUTSIDE_MESSAGE)
  }

  const sourceStat = await fs.promises.stat(sourcePath)

  let files: string[] = []
  const copyStart = performance.now()

  if (ownName || !sourceStat.isDirectory())
    await clearLinks(path.dirname(targetPath), path.basename(targetPath))
  if (sourceStat.isDirectory()) {
    await fs.promises.mkdir(targetPath, { recursive: true })
    const context = { ...createCopyContext(sourcePath, tempDir), ownSrc: true }
    files = await copyDir(sourcePath, targetPath, context)
  } else {
    await fs.promises.mkdir(path.dirname(targetPath), {
      recursive: true,
    })
    await fs.promises.copyFile(sourcePath, targetPath)
    files = [path.basename(targetPath)]
  }

  const copyTime = elapsedSeconds(copyStart)

  let totalSize = 0
  for (const file of files) {
    try {
      const stat = await fs.promises.lstat(path.join(targetPath, file))
      totalSize += stat.size
    } catch {
      // single file (blob): targetPath is the file itself
      const stat = await fs.promises.stat(targetPath)
      totalSize += stat.size
      break
    }
  }

  await fs.promises.rm(tempDir, { recursive: true, force: true })
  activeTempPaths.delete(tempDir)

  return report(files, totalSize, networkTime, copyTime, cloneStrategy)
}
