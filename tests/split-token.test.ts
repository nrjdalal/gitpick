import { describe, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { inspect } from "node:util"

import spawn from "../bin/external/nano-spawn"
import { splitToken } from "../bin/utils/split-token"

// The address git goes to for `url` when it gets `auth`. Nothing is fetched.
const goesTo = (auth: string[], url: string) =>
  execFileSync("git", [...auth, "ls-remote", "--get-url", url], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  })
    .toString()
    .trim()

describe("splitToken", () => {
  it.each(["https://github.com/owner/repo.git", "https://github.com/owner/re@po", "/a/folder"])(
    "leaves %s without a token as it is",
    (url) => {
      expect(splitToken(url)).toEqual({ url, auth: [] })
    },
  )

  it.each([
    ["made-up", "made-up"],
    ["user:made-up", "user:made-up"],
    ["made=up==", "made%3Dup%3D%3D"],
    ["made/up", "made/up"],
    ["made@up", "made@up"],
  ])("gives git the token %s for the repos of the owner alone", (token, sent) => {
    const { url, auth } = splitToken(`https://${token}@github.com/owner/repo.git`)
    expect(url).toBe("https://github.com/owner/repo.git")
    expect(goesTo(auth, url)).toBe(`https://${sent}@github.com/owner/repo.git`)
    for (const other of ["https://github.com/other/repo.git", "https://gitlab.com/owner/repo.git"])
      expect(goesTo(auth, other)).toBe(other)
  })
})

describe("the command text of an error", () => {
  const text = (...args: string[]) =>
    spawn("git", ["no-such-command", ...args]).catch((err) => err.message)

  it.each(["made-up", "user:made-up", "made=up==", "made/up", "made@up", "made\nup"])(
    "leaves out the token %j",
    async (token) => {
      const url = `https://${token}@github.com/owner/repo.git`
      const message = await text(url, ...splitToken(url).auth)
      expect(message).not.toContain("made")
      expect(message).toContain("https://github.com/owner/repo.git")
    },
  )

  it("leaves the token out of the whole error when the program cannot start", async () => {
    const url = "https://made-up@github.com/owner/repo.git"
    const error = await spawn("no-such-program", ["clone", url]).catch((err) => err)
    expect(error).toBeInstanceOf(Error)
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain("made-up@")
  })

  it("keeps an address without a token as it is", async () => {
    const url = "https://github.com/owner/repo/tree/main/@types/node"
    expect(await text(url)).toContain(url)
  })
})
