import spawn from "@/external/nano-spawn"
import { NO_BARE_REPO } from "@/utils/no-bare-repo"
import { splitToken } from "@/utils/split-token"

export const getDefaultBranch = async (repoUrl: string) => {
  const { url, auth } = splitToken(repoUrl)
  const remotes = (await spawn("git", [...NO_BARE_REPO, ...auth, "ls-remote", url])).stdout
  const headHash = remotes.match(/(.+)\s+HEAD/)?.[1]
  const branch = remotes.match(new RegExp(`${headHash}\\s+refs/heads/(.+)`))?.[1]
  if (!branch) {
    throw new Error("Could not determine default branch!")
  }
  return branch
}
