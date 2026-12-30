import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"

const CLI = ["node", resolve("dist/index.mjs")]
// Write artifacts under the OS temp dir (a native filesystem), not the repo/cwd.
// On WSL that keeps them on the ext4 root (/tmp), where symlinks work, even when
// gitpick is checked out on a /mnt Windows-drive mount. No probing, no
// conditional skips; native Windows needs the setup in AGENTS.md.
const ARTIFACTS = mkdtempSync(join(tmpdir(), "gitpick-cli-tests-"))
afterAll(() => rmSync(ARTIFACTS, { recursive: true, force: true }))

// --- helpers ---

function stripAnsi(s: string) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "")
}

async function run(args: string[], cwd?: string, cli: string[] = CLI, signal?: AbortSignal) {
  const proc = Bun.spawn([...cli, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    cwd,
    signal,
    // Give `--commit` a git identity so it works on a bare CI runner (which has
    // no global user.name/user.email). The missing-identity test spawns its own
    // process with these cleared, so it's unaffected.
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "gitpick test",
      GIT_AUTHOR_EMAIL: "test@gitpick.dev",
      GIT_COMMITTER_NAME: "gitpick test",
      GIT_COMMITTER_EMAIL: "test@gitpick.dev",
    },
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { output: stdout + stderr, exitCode: await proc.exited }
}

function parseLine(output: string) {
  return (
    stripAnsi(output)
      .split("\n")
      .find((l) => l.includes("✔")) || ""
  )
}

function tree(dir: string, prefix = ""): string {
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== ".git")
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
  let out = ""
  entries.forEach((e, i) => {
    const last = i === entries.length - 1
    const connector = last ? "└── " : "├── "
    if (e.isSymbolicLink()) {
      out += `${prefix}${connector}${e.name} -> ${readlinkSync(join(dir, e.name))}\n`
    } else if (e.isDirectory()) {
      out += `${prefix}${connector}${e.name}\n`
      out += tree(join(dir, e.name), `${prefix}${last ? "    " : "│   "}`)
    } else {
      out += `${prefix}${connector}${e.name}\n`
    }
  })
  return out
}

function getTree(dir: string) {
  if (!existsSync(dir)) return ""
  if (!lstatSync(dir).isDirectory()) return "(file)"
  return tree(dir).trimEnd()
}

// --- tree snapshots (sorted case-insensitive for bun's readdirSync) ---

const TREE_REPO_MAIN = [
  "├── file.txt",
  "├── folder",
  "│   ├── deep",
  "│   │   └── file.txt",
  "│   └── nested.txt",
  "├── README.md",
  "├── symdir -> folder",
  "└── symlink.txt -> file.txt",
].join("\n")

const TREE_REPO_DEV = [
  "├── dev.txt",
  "├── file.txt",
  "├── folder",
  "│   ├── deep",
  "│   │   └── file.txt",
  "│   └── nested.txt",
  "├── README.md",
  "├── symdir -> folder",
  "└── symlink.txt -> file.txt",
].join("\n")

// feat/nested slash branch = main + a distinctive root file
const TREE_REPO_NESTED = [
  "├── file.txt",
  "├── folder",
  "│   ├── deep",
  "│   │   └── file.txt",
  "│   └── nested.txt",
  "├── on-nested.txt",
  "├── README.md",
  "├── symdir -> folder",
  "└── symlink.txt -> file.txt",
].join("\n")

// `ignore` branch after `.gitpickignore` (folder/deep/ + *.md) is applied
const TREE_IGNORE = [
  "├── file.txt",
  "├── folder",
  "│   └── nested.txt",
  "├── symdir -> folder",
  "└── symlink.txt -> file.txt",
].join("\n")

const TREE_FOLDER = ["├── deep", "│   └── file.txt", "└── nested.txt"].join("\n")
const TREE_FOLDER_DEEP = "└── file.txt"
const TREE_BLOB_FILE = "└── file.txt"
const TREE_BLOB_NESTED = "└── nested.txt"
const TREE_BLOB_README = "└── README.md"

const TREE_GITLAB_REPO = [
  "├── .gitlab-ci.yml",
  "├── public",
  "│   ├── index.html",
  "│   └── style.css",
  "└── README.md",
].join("\n")

const TREE_GITLAB_PUBLIC = ["├── index.html", "└── style.css"].join("\n")

// --- test counter for unique artifact dirs ---

let n = 0
function target() {
  return join(ARTIFACTS, "cli", String(++n))
}

// --- high-level clone helper ---

async function cloneAndExpect(
  args: string[],
  expectedOutput: string,
  expectedTree: string,
  customTarget?: string,
) {
  const t = customTarget ? join(ARTIFACTS, "cli", customTarget) : target()
  if (existsSync(t) && !customTarget) rmSync(t, { recursive: true, force: true })

  const { output, exitCode } = await run(["clone", ...args, t])
  expect(parseLine(output)).toContain(expectedOutput)
  expect(exitCode).toBe(0)

  if (expectedTree === "(file)") {
    expect(lstatSync(t).isFile()).toBe(true)
  } else if (expectedTree) {
    expect(getTree(t)).toBe(expectedTree)
  } else {
    expect(existsSync(t)).toBe(true)
  }
}

// --- setup ---

beforeAll(() => {
  rmSync(join(ARTIFACTS, "cli"), { recursive: true, force: true })
  rmSync(join(ARTIFACTS, "config"), { recursive: true, force: true })
  mkdirSync(join(ARTIFACTS, "cli"), { recursive: true })
})

// =====================================================================
// DRY-RUN TESTS
// =====================================================================

describe("dry-run — URL parsing without cloning", () => {
  async function dryRun(args: string[], expected: string) {
    const { output, exitCode } = await run([...args, "--dry-run"])
    expect(exitCode).toBe(0)
    expect(parseLine(output)).toContain(expected)
  }

  // repo
  it(
    "shorthand repo",
    () => dryRun(["nrjdalal/picksuite"], "nrjdalal/picksuite repository:main > picksuite"),
    30000,
  )
  it(
    "full URL repo",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite"],
        "nrjdalal/picksuite repository:main > picksuite",
      ),
    30000,
  )

  // tree
  it(
    "shorthand tree",
    () =>
      dryRun(
        ["nrjdalal/picksuite/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder > folder",
      ),
    30000,
  )
  it(
    "full URL tree",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder > folder",
      ),
    30000,
  )
  it(
    "nested tree",
    () =>
      dryRun(
        ["nrjdalal/picksuite/tree/main/folder/deep"],
        "nrjdalal/picksuite tree:main folder/deep > deep",
      ),
    30000,
  )
  it(
    "full URL nested tree",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite/tree/main/folder/deep"],
        "nrjdalal/picksuite tree:main folder/deep > deep",
      ),
    30000,
  )

  // blob
  it(
    "shorthand blob",
    () =>
      dryRun(
        ["nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt > ./file.txt",
      ),
    30000,
  )
  it(
    "full URL blob",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt > ./file.txt",
      ),
    30000,
  )
  it(
    "nested blob",
    () =>
      dryRun(
        ["nrjdalal/picksuite/blob/main/folder/nested.txt"],
        "nrjdalal/picksuite blob:main folder/nested.txt > ./nested.txt",
      ),
    30000,
  )
  it(
    "deep nested blob",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite/blob/main/folder/deep/file.txt"],
        "nrjdalal/picksuite blob:main folder/deep/file.txt > ./file.txt",
      ),
    30000,
  )
  // An all-separator target ("/", "//", "\\") used to throw a TypeError building
  // the blob target; it must fall through to <sep>/<source basename> instead.
  it(
    "all-separator blob target does not crash",
    () =>
      dryRun(
        ["nrjdalal/picksuite/blob/main/file.txt", "/"],
        "nrjdalal/picksuite blob:main file.txt > /file.txt",
      ),
    30000,
  )

  // branch
  it(
    "-b dev",
    () =>
      dryRun(["nrjdalal/picksuite", "-b", "dev"], "nrjdalal/picksuite repository:dev > picksuite"),
    30000,
  )
  it(
    "full URL -b dev",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite", "-b", "dev"],
        "nrjdalal/picksuite repository:dev > picksuite",
      ),
    30000,
  )
  it(
    "tree/dev",
    () => dryRun(["nrjdalal/picksuite/tree/dev"], "nrjdalal/picksuite tree:dev > picksuite"),
    30000,
  )
  it(
    "full URL tree/dev",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite/tree/dev"],
        "nrjdalal/picksuite tree:dev > picksuite",
      ),
    30000,
  )

  // commit SHA
  it(
    "-b SHA",
    () =>
      dryRun(
        ["nrjdalal/picksuite", "-b", "8af536b"],
        "nrjdalal/picksuite repository:8af536b > picksuite",
      ),
    30000,
  )
  it(
    "/commit/ URL",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite/commit/8af536b"],
        "nrjdalal/picksuite repository:8af536b > picksuite",
      ),
    30000,
  )

  // submodules
  it(
    "-r shorthand",
    () => dryRun(["nrjdalal/picksuite", "-r"], "nrjdalal/picksuite repository:main > picksuite"),
    30000,
  )
  it(
    "-r full URL",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite", "-r"],
        "nrjdalal/picksuite repository:main > picksuite",
      ),
    30000,
  )

  // token
  it(
    "token URL",
    () =>
      dryRun(
        ["https://fake_token@github.com/nrjdalal/picksuite"],
        "nrjdalal/picksuite repository:main > picksuite",
      ),
    30000,
  )

  // git@ and .git
  it(
    "git@",
    () =>
      dryRun(
        ["git@github.com:nrjdalal/picksuite.git"],
        "nrjdalal/picksuite repository:main > picksuite",
      ),
    30000,
  )
  it(
    ".git suffix",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite.git"],
        "nrjdalal/picksuite repository:main > picksuite",
      ),
    30000,
  )
  it(
    "git@ tree",
    () =>
      dryRun(
        ["git@github.com:nrjdalal/picksuite.git/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder > folder",
      ),
    30000,
  )
  it(
    ".git tree",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite.git/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder > folder",
      ),
    30000,
  )

  // branch override
  it(
    "branch override",
    () =>
      dryRun(
        ["nrjdalal/picksuite/tree/dev/folder", "-b", "main"],
        "nrjdalal/picksuite tree:main folder > folder",
      ),
    30000,
  )
  it(
    "branch override URL",
    () =>
      dryRun(
        ["https://github.com/nrjdalal/picksuite/tree/dev/folder", "-b", "main"],
        "nrjdalal/picksuite tree:main folder > folder",
      ),
    30000,
  )

  // custom target
  it(
    "custom target repo",
    () => dryRun(["nrjdalal/picksuite", "my-dir"], "nrjdalal/picksuite repository:main > my-dir"),
    30000,
  )
  it(
    "custom target tree",
    () =>
      dryRun(
        ["nrjdalal/picksuite/tree/main/folder", "my-folder"],
        "nrjdalal/picksuite tree:main folder > my-folder",
      ),
    30000,
  )

  // raw URL
  it(
    "raw URL refs/heads",
    () =>
      dryRun(
        ["https://raw.githubusercontent.com/nrjdalal/picksuite/refs/heads/main/file.txt"],
        "nrjdalal/picksuite raw:main file.txt > file.txt",
      ),
    30000,
  )
  it(
    "raw URL refs/tags",
    () =>
      dryRun(
        ["https://raw.githubusercontent.com/nrjdalal/picksuite/refs/tags/main/file.txt"],
        "nrjdalal/picksuite raw:main file.txt > file.txt",
      ),
    30000,
  )
  it(
    "raw shorthand refs/heads",
    () =>
      dryRun(
        ["nrjdalal/picksuite/refs/heads/main/file.txt"],
        "nrjdalal/picksuite raw:main file.txt > file.txt",
      ),
    30000,
  )
  it(
    "raw URL refs/remotes",
    () =>
      dryRun(
        ["https://raw.githubusercontent.com/nrjdalal/picksuite/refs/remotes/origin/main/file.txt"],
        "nrjdalal/picksuite raw:origin/main file.txt > file.txt",
      ),
    30000,
  )

  // gitlab
  it(
    "gitlab repo",
    () =>
      dryRun(
        ["https://gitlab.com/pages/plain-html", "-b", "main"],
        "pages/plain-html repository:main > plain-html",
      ),
    30000,
  )
  it(
    "gitlab tree",
    () =>
      dryRun(
        ["https://gitlab.com/pages/plain-html/-/tree/main/public"],
        "pages/plain-html tree:main public > public",
      ),
    30000,
  )
  it(
    "gitlab blob",
    () =>
      dryRun(
        ["https://gitlab.com/pages/plain-html/-/blob/main/README.md"],
        "pages/plain-html blob:main README.md > ./README.md",
      ),
    30000,
  )

  // bitbucket
  it(
    "bitbucket repo",
    () =>
      dryRun(
        ["https://bitbucket.org/snakeyaml/snakeyaml", "-b", "master"],
        "snakeyaml/snakeyaml repository:master > snakeyaml",
      ),
    30000,
  )
  it(
    "bitbucket src path",
    () =>
      dryRun(
        ["https://bitbucket.org/snakeyaml/snakeyaml/src/master/src"],
        "snakeyaml/snakeyaml tree:master src > src",
      ),
    30000,
  )

  // codeberg
  it(
    "codeberg repo",
    () =>
      dryRun(
        ["https://codeberg.org/Codeberg/avatars", "-b", "main"],
        "Codeberg/avatars repository:main > avatars",
      ),
    30000,
  )
  it(
    "codeberg src/branch path",
    () =>
      dryRun(
        ["https://codeberg.org/Codeberg/avatars/src/branch/main/example"],
        "Codeberg/avatars tree:main example > example",
      ),
    30000,
  )
  it(
    "codeberg src/tag path",
    () =>
      dryRun(
        ["https://codeberg.org/Codeberg/avatars/src/tag/v1.0.0/example"],
        "Codeberg/avatars tree:v1.0.0 example > example",
      ),
    30000,
  )
  it(
    "codeberg src/commit path",
    () =>
      dryRun(
        [
          "https://codeberg.org/Codeberg/avatars/src/commit/c86887927797ce57a7e4666494903a4e9b1e901c/example",
        ],
        "Codeberg/avatars tree:c86887927797ce57a7e4666494903a4e9b1e901c example > example",
      ),
    30000,
  )
  it(
    "codeberg raw/branch file",
    () =>
      dryRun(
        ["https://codeberg.org/Codeberg/avatars/raw/branch/main/README.md"],
        "Codeberg/avatars blob:main README.md > ./README.md",
      ),
    30000,
  )
  it(
    "codeberg media/branch file",
    () =>
      dryRun(
        ["https://codeberg.org/Codeberg/avatars/media/branch/main/README.md"],
        "Codeberg/avatars blob:main README.md > ./README.md",
      ),
    30000,
  )
  it(
    "codeberg git@ repo",
    () =>
      dryRun(
        ["git@codeberg.org:Codeberg/avatars", "-b", "main"],
        "Codeberg/avatars repository:main > avatars",
      ),
    30000,
  )
  it(
    "codeberg git@ src path",
    () =>
      dryRun(
        ["git@codeberg.org:Codeberg/avatars/src/branch/main/example"],
        "Codeberg/avatars tree:main example > example",
      ),
    30000,
  )
})

// =====================================================================
// CLI CLONE TESTS
// =====================================================================

describe("default — gitpick <url/shorthand>", () => {
  it(
    "shorthand repo",
    () =>
      cloneAndExpect(["nrjdalal/picksuite"], "nrjdalal/picksuite repository:main", TREE_REPO_MAIN),
    30000,
  )
  it(
    "full URL repo",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
      ),
    30000,
  )
  it(
    "git@ repo",
    () =>
      cloneAndExpect(
        ["git@github.com:nrjdalal/picksuite.git"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
      ),
    30000,
  )
  it(
    ".git suffix repo",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite.git"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
      ),
    30000,
  )

  it(
    "shorthand tree",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
      ),
    30000,
  )
  it(
    "full URL tree",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
      ),
    30000,
  )
  it(
    "git@ tree",
    () =>
      cloneAndExpect(
        ["git@github.com:nrjdalal/picksuite.git/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
      ),
    30000,
  )
  it(
    ".git suffix tree",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite.git/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
      ),
    30000,
  )
  it(
    "nested tree",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/tree/main/folder/deep"],
        "nrjdalal/picksuite tree:main folder/deep",
        TREE_FOLDER_DEEP,
      ),
    30000,
  )

  it(
    "shorthand blob",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt",
        TREE_BLOB_FILE,
      ),
    30000,
  )
  it(
    "full URL blob",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt",
        TREE_BLOB_FILE,
      ),
    30000,
  )
  it(
    "nested blob",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/blob/main/folder/nested.txt"],
        "nrjdalal/picksuite blob:main folder/nested.txt",
        TREE_BLOB_NESTED,
      ),
    30000,
  )
  it(
    "deep nested blob",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite/blob/main/folder/deep/file.txt"],
        "nrjdalal/picksuite blob:main folder/deep/file.txt",
        TREE_BLOB_FILE,
      ),
    30000,
  )
})

describe("transport fast path (opt-in via --fast)", () => {
  // The fast paths (raw GET, tarball) are opt-in; these helpers pass --fast so
  // the cases below exercise them. Default (no --fast) behavior is pinned by the
  // "defaults to a clone" cases at the end of this block.
  async function strategy(args: string[]) {
    const t = target()
    if (existsSync(t)) rmSync(t, { recursive: true, force: true })
    const { output, exitCode } = await run(["clone", ...args, t, "--verbose", "-o", "--fast"])
    expect(exitCode).toBe(0)
    return stripAnsi(output)
  }

  // Pick a single file to `<name>` (a file path) and return the verbose log plus
  // the written bytes, so a case can assert BOTH the strategy and the content
  // from one network round-trip.
  async function pickFile(args: string[], name: string, signal?: AbortSignal) {
    const t = join(ARTIFACTS, "cli", name)
    rmSync(t, { recursive: true, force: true })
    const all = ["clone", ...args, t, "--verbose", "-o", "--fast"]
    const { output, exitCode } = await run(all, undefined, CLI, signal)
    if (!signal?.aborted) expect(exitCode).toBe(0)
    return { out: stripAnsi(output), content: existsSync(t) ? readFileSync(t, "utf8") : null }
  }

  // Codeberg can be slow or down for minutes. A test that picks from it then
  // prints a line and ends. An answer below 500 counts, so a wrong one still fails.
  async function noAnswer(url: string) {
    let why = ""
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
      await res.arrayBuffer()
      if (res.status >= 500) why = `status ${res.status}`
    } catch (error) {
      why = (error as Error).name
    }
    if (why) console.log(`skipped, no answer from ${new URL(url).host}: ${why}`)
    return why !== ""
  }

  // The host can answer that check and then not the pick, so the pick has a limit too.
  async function pickCodeberg(url: string, name: string) {
    if (await noAnswer(url)) return null
    const signal = AbortSignal.timeout(15000)
    const picked = await pickFile([url], name, signal)
    if (!signal.aborted) return picked
    console.log("skipped, no answer from codeberg.org: the pick took over 15 s")
    return null
  }

  // A blob pick should be one raw-endpoint GET, not a whole-tree clone. If the
  // fast path silently broke, blobs would still work via the clone fallback and
  // the correctness tests above would stay green - this pins the fast path.
  it("blob pick uses a raw GET", async () => {
    expect(await strategy(["nrjdalal/picksuite/blob/main/file.txt"])).toContain("raw (single GET)")
  }, 30000)
  // A folder pick goes through the tarball fast path (not raw, not a clone).
  it("tree pick uses the tarball path", async () => {
    expect(await strategy(["nrjdalal/picksuite/tree/main/folder"])).toContain("tarball (stream)")
  }, 30000)
  // A whole-repo pick fast-paths through the tarball too.
  it("repository pick uses the tarball path", async () => {
    expect(await strategy(["nrjdalal/picksuite"])).toContain("tarball (stream)")
  }, 30000)
  // --recursive must NOT use the tarball (archives carry no submodules); it
  // falls back to a git clone.
  it("recursive pick skips the tarball (uses a clone)", async () => {
    const out = await strategy(["nrjdalal/picksuite", "-r"])
    expect(out).not.toContain("tarball")
    expect(out).toMatch(/shallow|full/)
  }, 30000)

  // Fast paths are OPT-IN: without --fast, every pick uses the git clone path,
  // so behavior is byte-for-byte the pre-fast-path default (enterprise-safe).
  it("blob pick defaults to a clone without --fast", async () => {
    const t = target()
    if (existsSync(t)) rmSync(t, { recursive: true, force: true })
    const { output } = await run([
      "clone",
      "nrjdalal/picksuite/blob/main/file.txt",
      t,
      "--verbose",
      "-o",
    ])
    const out = stripAnsi(output)
    expect(out).not.toContain("raw (single GET)")
    expect(out).toMatch(/shallow|full/)
  }, 30000)

  it("tree pick defaults to a clone without --fast", async () => {
    const t = target()
    if (existsSync(t)) rmSync(t, { recursive: true, force: true })
    const { output } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--verbose",
      "-o",
    ])
    const out = stripAnsi(output)
    expect(out).not.toContain("tarball")
    expect(out).toMatch(/shallow|full/)
  }, 30000)

  // A SHA can't be shallow-cloned, so the default (no --fast) path full-clones it.
  // Preserves the pre-#69 "reports full clone strategy for SHA" assertion, which
  // was repurposed to cover the --fast tarball case.
  it("SHA pick defaults to a full clone without --fast", async () => {
    const t = target()
    if (existsSync(t)) rmSync(t, { recursive: true, force: true })
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite",
      "-b",
      "8af536b",
      t,
      "--verbose",
      "-o",
    ])
    expect(exitCode).toBe(0)
    const stripped = stripAnsi(output)
    expect(stripped).toContain("full (depth=full)")
    expect(stripped).not.toContain("tarball")
  }, 30000)

  it("GITPICK_FAST=1 opts into the fast path without the flag", async () => {
    const t = target()
    if (existsSync(t)) rmSync(t, { recursive: true, force: true })
    const proc = Bun.spawn(
      [...CLI, "clone", "nrjdalal/picksuite/tree/main/folder", t, "--verbose", "-o"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, GITPICK_FAST: "1" } },
    )
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    expect(stripAnsi(stdout + stderr)).toContain("tarball (stream)")
  }, 30000)

  // Fast path returns byte-correct content, not merely a fast strategy label.
  it("github blob → raw with correct content", async () => {
    const { out, content } = await pickFile(["nrjdalal/picksuite/blob/main/file.txt"], "t-gh.txt")
    expect(out).toContain("raw (single GET)")
    expect(content?.trim()).toBe("root file")
  }, 30000)

  it("gitlab blob → raw with content", async () => {
    const { out, content } = await pickFile(
      ["https://gitlab.com/pages/plain-html/-/blob/main/README.md"],
      "t-gl.md",
    )
    expect(out).toContain("raw (single GET)")
    expect((content ?? "").length).toBeGreaterThan(0)
  }, 30000)

  it("codeberg branch blob → raw with content", { retry: 2, timeout: 30000 }, async () => {
    const url = "https://codeberg.org/Codeberg/avatars/raw/branch/main/README.md"
    const picked = await pickCodeberg(url, "t-cb.md")
    if (!picked) return
    const { out, content } = picked
    expect(out).toContain("raw (single GET)")
    expect((content ?? "").length).toBeGreaterThan(0)
  })

  // Regression guard for a review finding: the old codeberg URL hardcoded
  // /raw/branch/{ref}, which 404s for a tag and silently fell back to a clone.
  // The kind-less /raw/{ref}/ (a 303 fetch follows) must fast-path a tag too.
  it("codeberg tag blob → raw, not a clone fallback", { retry: 2, timeout: 30000 }, async () => {
    const url = "https://codeberg.org/Codeberg/avatars/raw/tag/v1.0.0/README.md"
    const picked = await pickCodeberg(url, "t-cb-tag.md")
    if (!picked) return
    const { out, content } = picked
    expect(out).toContain("raw (single GET)")
    expect(out).not.toContain("depth=")
    expect((content ?? "").length).toBeGreaterThan(0)
  })

  // A branch shadowed by a LONGER tag (picksuite: branch `shadow` + tag
  // `shadow/extra`) is the one case where the raw endpoint resolves the ref
  // differently than the clone path: the host greedily resolves the longer ref
  // (the tag), matching how the blob URL was generated, so blob/shadow/extra/...
  // fast-paths to the tag's file rather than erroring on branch `shadow`. git
  // forbids a branch `shadow` next to a branch `shadow/extra`, so only a tag can
  // shadow a branch like this. This pins the fast path's behavior.
  it("resolves a branch shadowed by a longer tag via the raw endpoint", async () => {
    const { out, content } = await pickFile(
      ["nrjdalal/picksuite/blob/shadow/extra/file.txt"],
      "t-shadow.txt",
    )
    expect(out).toContain("raw (single GET)")
    expect(content?.trim()).toBe("root file")
  }, 30000)
})

describe("no prefix — gitpick <url> (without clone keyword)", () => {
  async function noPrefixClone(args: string[], expectedOutput: string, expectedTree: string) {
    const t = target()
    if (existsSync(t)) rmSync(t, { recursive: true, force: true })

    const { output, exitCode } = await run([...args, t])
    expect(parseLine(output)).toContain(expectedOutput)
    expect(exitCode).toBe(0)

    if (expectedTree === "(file)") {
      expect(lstatSync(t).isFile()).toBe(true)
    } else if (expectedTree) {
      expect(getTree(t)).toBe(expectedTree)
    } else {
      expect(existsSync(t)).toBe(true)
    }
  }

  it(
    "repo without clone prefix",
    () =>
      noPrefixClone(["nrjdalal/picksuite"], "nrjdalal/picksuite repository:main", TREE_REPO_MAIN),
    30000,
  )
  it(
    "tree without clone prefix",
    () =>
      noPrefixClone(
        ["nrjdalal/picksuite/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
      ),
    30000,
  )
  it(
    "blob without clone prefix",
    () =>
      noPrefixClone(
        ["nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt",
        TREE_BLOB_FILE,
      ),
    30000,
  )
})

describe("target — gitpick <url> [target]", () => {
  it(
    "repo → custom dir",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
        "my-repo",
      ),
    30000,
  )
  it(
    "tree → custom dir",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
        "my-folder",
      ),
    30000,
  )
  it(
    "blob → custom dir",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt",
        TREE_BLOB_FILE,
        "my-blob",
      ),
    30000,
  )

  it(
    "repo → nested path",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
        "nested/path/repo",
      ),
    30000,
  )
  it(
    "tree → nested path",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/tree/main/folder"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
        "nested/path/folder",
      ),
    30000,
  )
  it(
    "blob → nested path",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt",
        TREE_BLOB_FILE,
        "nested/path/blob",
      ),
    30000,
  )

  it(
    "blob → renamed.txt",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt",
        "(file)",
        "renamed.txt",
      ),
    30000,
  )
  it(
    "blob → nested renamed",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/blob/main/file.txt"],
        "nrjdalal/picksuite blob:main file.txt",
        "(file)",
        "some/path/renamed.txt",
      ),
    30000,
  )

  // A POSIX-absolute target for a blob must land at that absolute path, not at
  // a cwd-relative copy of it (the leading "/" used to be dropped on rebuild).
  it("blob → absolute target", async () => {
    const abs = resolve(ARTIFACTS, "cli", "abs-blob.txt")
    if (existsSync(abs)) rmSync(abs)
    const { exitCode } = await run(["clone", "nrjdalal/picksuite/blob/main/file.txt", abs, "-o"])
    expect(exitCode).toBe(0)
    expect(existsSync(abs)).toBe(true)
    expect(readFileSync(abs, "utf8").trim()).toBe("root file")
  }, 30000)
})

describe("branch — gitpick <url> -b [branch/SHA]", () => {
  it(
    "-b dev shorthand",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite", "-b", "dev"],
        "nrjdalal/picksuite repository:dev",
        TREE_REPO_DEV,
      ),
    30000,
  )
  it(
    "-b dev full URL",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite", "-b", "dev"],
        "nrjdalal/picksuite repository:dev",
        TREE_REPO_DEV,
      ),
    30000,
  )
  it(
    "tree/dev",
    () =>
      cloneAndExpect(["nrjdalal/picksuite/tree/dev"], "nrjdalal/picksuite tree:dev", TREE_REPO_DEV),
    30000,
  )
  it(
    "tree/dev URL",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite/tree/dev"],
        "nrjdalal/picksuite tree:dev",
        TREE_REPO_DEV,
      ),
    30000,
  )

  it(
    "-b short SHA",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite", "-b", "8af536b"],
        "nrjdalal/picksuite repository:8af536b",
        TREE_REPO_MAIN,
      ),
    30000,
  )
  it(
    "/commit/ URL",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite/commit/8af536b"],
        "nrjdalal/picksuite repository:8af536b",
        TREE_REPO_MAIN,
      ),
    30000,
  )
  it(
    "-b full SHA",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite", "-b", "8af536b29d38630301fc47f2e088c41248d41932"],
        "nrjdalal/picksuite repository:8af536b29d38630301fc47f2e088c41248d41932",
        TREE_REPO_MAIN,
      ),
    30000,
  )

  it(
    "branch override",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/tree/dev/folder", "-b", "main"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
      ),
    30000,
  )
  it(
    "branch override URL",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite/tree/dev/folder", "-b", "main"],
        "nrjdalal/picksuite tree:main folder",
        TREE_FOLDER,
      ),
    30000,
  )

  it(
    "blob from dev branch",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/blob/dev/dev.txt"],
        "nrjdalal/picksuite blob:dev dev.txt",
        "",
      ),
    30000,
  )
})

describe("slash branch — gitpick <url>/tree/<branch-with-slash>/<path>", () => {
  // picksuite has `feat/nested` but no `feat` branch, so a successful clone
  // proves the branch/path split was re-anchored against the real refs.
  it("resolves a slash branch and its sub-path", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/feat/nested/folder",
      t,
      "--verbose",
    ])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("@ feat/nested")
    expect(getTree(t)).toBe(TREE_FOLDER)
  }, 30000)
  it("resolves a slash branch with no sub-path (whole repo)", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/feat/nested",
      t,
      "--verbose",
    ])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("@ feat/nested")
    expect(getTree(t)).toBe(TREE_REPO_NESTED)
  }, 30000)
  it("re-anchors when a tag shadows a longer branch", async () => {
    // picksuite has tag `release` AND branch `release/1.0`. `--branch release`
    // optimistically matches the tag, whose tree lacks `1.0/folder`; the missing
    // sub-path triggers a re-anchor to branch `release/1.0`.
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/release/1.0/folder",
      t,
      "--verbose",
    ])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("@ release/1.0")
    expect(getTree(t)).toBe(TREE_FOLDER)
  }, 30000)
  it("does not hijack a real-branch sub-path miss into a shadowing tag", async () => {
    // branch `shadow` exists AND tag `shadow/extra` exists, but `extra` is not on
    // branch `shadow`. `--branch shadow` checks out the real branch (not detached),
    // so the missing sub-path must stay a clean not-found — never the tag's tree.
    const t = target()
    const { exitCode } = await run(["clone", "nrjdalal/picksuite/tree/shadow/extra", t])
    expect(exitCode).not.toBe(0)
    expect(getTree(t)).toBe("")
  }, 30000)
})

describe("tag — gitpick <url>/tree/<tag>", () => {
  it(
    "clones a tag ref",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite/tree/v1.0"],
        "nrjdalal/picksuite tree:v1.0",
        TREE_REPO_MAIN,
      ),
    30000,
  )
})

describe("gitpickignore — source .gitpickignore excludes paths from the copy", () => {
  it("excludes matched paths and never copies .gitpickignore itself", async () => {
    const t = target()
    // picksuite `ignore` branch carries `.gitpickignore` (folder/deep/ + *.md)
    const { exitCode } = await run(["clone", "nrjdalal/picksuite/tree/ignore", t])
    expect(exitCode).toBe(0)
    expect(getTree(t)).toBe(TREE_IGNORE)
    expect(existsSync(join(t, ".gitpickignore"))).toBe(false)
  }, 30000)
})

describe("overwrite — gitpick <url> -o / -f", () => {
  it("-o re-clone", async () => {
    const t = target()
    await run(["clone", "nrjdalal/picksuite/tree/main/folder", "-o", t])
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      "-o",
      t,
    ])
    expect(exitCode).toBe(0)
    expect(parseLine(output)).toContain("nrjdalal/picksuite tree:main folder")
    expect(getTree(t)).toBe(TREE_FOLDER)
  }, 60000)

  it("-f re-clone", async () => {
    const t = target()
    await run(["clone", "nrjdalal/picksuite/tree/main/folder", "-f", t])
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      "-f",
      t,
    ])
    expect(exitCode).toBe(0)
    expect(parseLine(output)).toContain("nrjdalal/picksuite tree:main folder")
    expect(getTree(t)).toBe(TREE_FOLDER)
  }, 60000)
})

describe("overwrite rejection", () => {
  it("rejects non-empty dir without -o", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    writeFileSync(join(t, "existing.txt"), "existing")

    const { output, exitCode } = await run(["clone", "nrjdalal/picksuite", t])
    expect(exitCode).toBe(1)
    expect(stripAnsi(output)).toContain("not empty")
  }, 30000)

  it("rejects existing blob without -o", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    writeFileSync(join(t, "file.txt"), "existing")

    const { output, exitCode } = await run(["clone", "nrjdalal/picksuite/blob/main/file.txt", t])
    expect(exitCode).toBe(1)
    expect(stripAnsi(output)).toContain("target file exists")
  }, 30000)

  it("allows clone into empty dir", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })

    const { exitCode } = await run(["clone", "nrjdalal/picksuite", t])
    expect(exitCode).toBe(0)
    expect(getTree(t)).toBe(TREE_REPO_MAIN)
  }, 30000)
})

describe("recursive — gitpick <url> -r", () => {
  it(
    "-r shorthand",
    () =>
      cloneAndExpect(
        ["nrjdalal/picksuite", "-r"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
      ),
    30000,
  )
  it(
    "-r full URL",
    () =>
      cloneAndExpect(
        ["https://github.com/nrjdalal/picksuite", "-r"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
      ),
    30000,
  )
})

describe("raw URL", () => {
  it(
    "raw.githubusercontent.com",
    () =>
      cloneAndExpect(
        ["https://raw.githubusercontent.com/nrjdalal/picksuite/refs/heads/main/file.txt"],
        "nrjdalal/picksuite raw:main file.txt",
        "(file)",
      ),
    30000,
  )
})

describe("token URL", () => {
  it(
    "public repo with token",
    () =>
      cloneAndExpect(
        ["https://fake_token@github.com/nrjdalal/picksuite"],
        "nrjdalal/picksuite repository:main",
        TREE_REPO_MAIN,
      ),
    30000,
  )
})

describe("gitlab", () => {
  it(
    "repo",
    () =>
      cloneAndExpect(
        ["https://gitlab.com/pages/plain-html", "-b", "main"],
        "pages/plain-html repository:main",
        TREE_GITLAB_REPO,
      ),
    30000,
  )
  it(
    "tree",
    () =>
      cloneAndExpect(
        ["https://gitlab.com/pages/plain-html/-/tree/main/public"],
        "pages/plain-html tree:main public",
        TREE_GITLAB_PUBLIC,
      ),
    30000,
  )
  it(
    "blob",
    () =>
      cloneAndExpect(
        ["https://gitlab.com/pages/plain-html/-/blob/main/README.md"],
        "pages/plain-html blob:main README.md",
        TREE_BLOB_README,
      ),
    30000,
  )
})

// =====================================================================
// CLI FLAGS
// =====================================================================

describe("CLI flags", () => {
  it("--version", async () => {
    const { output, exitCode } = await run(["--version"])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("gitpick@")
  })

  it("--help (no args)", async () => {
    const { output, exitCode } = await run([])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("clone specific directories or files")
  })

  it("--dry-run exits 0 without cloning", async () => {
    const { output, exitCode } = await run(["nrjdalal/picksuite", "--dry-run"])
    expect(exitCode).toBe(0)
    expect(parseLine(output)).toContain("nrjdalal/picksuite repository:main")
  }, 30000)
})

// =====================================================================
// INTEGRITY
// =====================================================================

describe("integrity — .git exclusion, symlinks, content", () => {
  // references first clone (test #1 in "default" section)
  const repoDir = join(ARTIFACTS, "cli", "1")

  it(".git excluded", () => {
    expect(existsSync(join(repoDir, ".git"))).toBe(false)
  })

  it("symlink.txt is a symlink", () => {
    expect(lstatSync(join(repoDir, "symlink.txt")).isSymbolicLink()).toBe(true)
  })

  it("symdir is a symlink", () => {
    expect(lstatSync(join(repoDir, "symdir")).isSymbolicLink()).toBe(true)
  })

  it("symlink.txt → file.txt", () => {
    expect(readlinkSync(join(repoDir, "symlink.txt"))).toBe("file.txt")
  })

  it("symdir → folder", () => {
    expect(readlinkSync(join(repoDir, "symdir"))).toBe("folder")
  })

  it("file.txt content", () => {
    expect(readFileSync(join(repoDir, "file.txt"), "utf-8").trim()).toBe("root file")
  })

  it("folder/nested.txt content", () => {
    expect(readFileSync(join(repoDir, "folder/nested.txt"), "utf-8").trim()).toBe("nested file")
  })

  it("folder/deep/file.txt content", () => {
    expect(readFileSync(join(repoDir, "folder/deep/file.txt"), "utf-8").trim()).toBe("deep file")
  })

  it.skipIf(process.platform !== "win32")(
    "keeps symlinks when git's own config turns them off",
    async () => {
      const gitConfig = resolve(ARTIFACTS, "cli", "no-symlinks.gitconfig")
      writeFileSync(gitConfig, "[core]\n\tsymlinks = false\n")
      const before = process.env.GIT_CONFIG_GLOBAL
      process.env.GIT_CONFIG_GLOBAL = gitConfig
      try {
        const t = target()
        const { exitCode } = await run(["clone", "nrjdalal/picksuite", t])
        expect(exitCode).toBe(0)
        expect(readlinkSync(join(t, "symlink.txt"))).toBe("file.txt")
        expect(readlinkSync(join(t, "symdir"))).toBe("folder")
        expect(readFileSync(join(t, "symdir", "nested.txt"), "utf-8").trim()).toBe("nested file")
      } finally {
        if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL
        else process.env.GIT_CONFIG_GLOBAL = before
      }
    },
    30000,
  )
})

// =====================================================================
// CONFIG FILE
// =====================================================================

describe("config — .gitpick.jsonc", () => {
  const configDir = join(ARTIFACTS, "config")

  const CONFIG_TREES: Record<number, string> = {
    1: TREE_REPO_MAIN,
    2: TREE_REPO_MAIN,
    3: TREE_REPO_MAIN,
    4: TREE_REPO_MAIN,
    5: TREE_FOLDER,
    6: TREE_FOLDER,
    7: TREE_FOLDER,
    8: TREE_FOLDER,
    9: TREE_BLOB_FILE,
    10: TREE_REPO_DEV,
    11: TREE_REPO_DEV,
    12: TREE_REPO_MAIN,
    13: TREE_FOLDER,
    14: TREE_REPO_MAIN,
    15: TREE_GITLAB_REPO,
    16: TREE_GITLAB_PUBLIC,
  }

  beforeAll(async () => {
    rmSync(configDir, { recursive: true, force: true })
    mkdirSync(configDir, { recursive: true })
    copyFileSync("tests/fixtures.jsonc", join(configDir, ".gitpick.jsonc"))

    // run gitpick with no args in the config dir to trigger config mode
    const { exitCode } = await run([], resolve(configDir))
    expect(exitCode).toBe(0)
  }, 600000)

  for (let i = 1; i <= 16; i++) {
    it(`entry #${i}`, () => {
      const dir = join(configDir, String(i))
      expect(existsSync(dir)).toBe(true)
      expect(readdirSync(dir).length).toBeGreaterThan(0)

      const expected = CONFIG_TREES[i]
      if (expected) {
        expect(getTree(dir)).toBe(expected)
      }
    })
  }
})

// =====================================================================
// TREE OUTPUT
// =====================================================================

describe("--tree output", () => {
  function parseTreeOutput(output: string) {
    const stripped = stripAnsi(output).trim()
    const lines = stripped.split("\n")
    // The header abbreviates a home-dir target as `~/...`. On Windows
    // os.tmpdir() — where ARTIFACTS lives — sits under the home dir, so expand
    // the `~` back to keep the absolute-path assertions platform-independent.
    const header = lines[0].replace(/^~(?=\/)/, homedir())
    return { header, tree: lines.slice(1).join("\n") }
  }

  const fwd = (s: string) => s.replaceAll("\\", "/")

  it("clone tree shows header and tree", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--tree",
    ])
    expect(exitCode).toBe(0)
    const { header, tree } = parseTreeOutput(output)
    expect(fwd(header)).toContain(fwd(t))
    expect(tree).toBe(TREE_FOLDER)
  }, 30000)

  it("clone repo shows header and full tree", async () => {
    const t = target()
    const { output, exitCode } = await run(["clone", "nrjdalal/picksuite", t, "--tree"])
    expect(exitCode).toBe(0)
    const { header, tree } = parseTreeOutput(output)
    expect(fwd(header)).toContain(fwd(t))
    expect(tree).toBe(TREE_REPO_MAIN)
  }, 30000)

  it("no human-readable output with --tree", async () => {
    const t = target()
    const { output } = await run(["clone", "nrjdalal/picksuite/tree/main/folder", t, "--tree"])
    expect(stripAnsi(output)).not.toContain("GitPick")
    expect(stripAnsi(output)).not.toContain("✔")
    expect(stripAnsi(output)).not.toContain("Picked")
  }, 30000)

  it("dry-run tree shows header and tree without leaving files", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--dry-run",
      "--tree",
    ])
    expect(exitCode).toBe(0)
    const { header, tree } = parseTreeOutput(output)
    expect(fwd(header)).toContain(fwd(t))
    expect(tree).toBe(TREE_FOLDER)
    expect(existsSync(resolve(t))).toBe(false)
  }, 30000)

  it("dry-run repo shows header and full tree", async () => {
    const t = target()
    const { output, exitCode } = await run(["nrjdalal/picksuite", t, "--dry-run", "--tree"])
    expect(exitCode).toBe(0)
    const { header, tree } = parseTreeOutput(output)
    expect(fwd(header)).toContain(fwd(t))
    expect(tree).toBe(TREE_REPO_MAIN)
  }, 30000)

  it("header uses ./ for relative paths", async () => {
    // A deliberately cwd-relative target (not the absolute os.tmpdir ARTIFACTS)
    // to exercise the ./ display. A folder pick, so no symlinks are involved, and
    // `.test-artifacts` is gitignored so it never dirties the checkout.
    const rel = join(".test-artifacts", "rel-header")
    rmSync(rel, { recursive: true, force: true })
    try {
      const { output, exitCode } = await run([
        "clone",
        "nrjdalal/picksuite/tree/main/folder",
        rel,
        "--tree",
      ])
      expect(exitCode).toBe(0)
      const { header } = parseTreeOutput(output)
      expect(header.startsWith("./")).toBe(true)
    } finally {
      rmSync(rel, { recursive: true, force: true })
    }
  }, 30000)

  it("blob shows parent dir header and file node", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/blob/main/file.txt",
      t,
      "--tree",
    ])
    expect(exitCode).toBe(0)
    const { header, tree } = parseTreeOutput(output)
    expect(fwd(header)).toContain(fwd(join(ARTIFACTS, "cli")))
    expect(tree).toBe("└── file.txt")
  }, 30000)

  it("dry-run blob shows parent dir header and file node", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "nrjdalal/picksuite/blob/main/file.txt",
      t,
      "--dry-run",
      "--tree",
    ])
    expect(exitCode).toBe(0)
    const { header, tree } = parseTreeOutput(output)
    expect(fwd(header)).toContain(fwd(join(ARTIFACTS, "cli")))
    expect(tree).toBe("└── file.txt")
  }, 30000)
})

// =====================================================================
// QUIET & VERBOSE
// =====================================================================

describe("--quiet output", () => {
  it("suppresses all output on clone", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "-q",
    ])
    expect(exitCode).toBe(0)
    expect(output.trim()).toBe("")
  }, 30000)

  it("suppresses all output on dry-run", async () => {
    const { output, exitCode } = await run(["nrjdalal/picksuite", "--dry-run", "-q"])
    expect(exitCode).toBe(0)
    expect(output.trim()).toBe("")
  }, 30000)
})

describe("--verbose output", () => {
  it("shows clone metadata and stats on success", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--verbose",
      "--fast",
    ])
    expect(exitCode).toBe(0)
    const stripped = stripAnsi(output)
    expect(stripped).toContain("clone:")
    expect(stripped).toContain("tarball")
    expect(stripped).toContain("from:")
    expect(stripped).toContain("picksuite.git")
    expect(stripped).toContain("files:")
    expect(stripped).toContain("network:")
    expect(stripped).toContain("copy:")
    expect(stripped).toContain("total:")
    expect(stripped).toMatch(/\d+ B|\d+\.\d+ KB|\d+\.\d+ MB/)
  }, 30000)

  // A commit SHA now fast-paths through the tarball too (codeload accepts a SHA
  // ref), where it previously forced a full clone.
  it("uses the tarball path for a SHA pick", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite",
      "-b",
      "8af536b",
      t,
      "--verbose",
      "--fast",
    ])
    expect(exitCode).toBe(0)
    const stripped = stripAnsi(output)
    expect(stripped).toContain("tarball (stream)")
  }, 30000)
})

describe("--quiet / --verbose interactions", () => {
  it("--quiet with --tree shows tree only, no banner or spinner", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "-q",
      "--tree",
    ])
    expect(exitCode).toBe(0)
    const stripped = stripAnsi(output)
    // tree output still shows (--tree takes precedence for its own output)
    expect(stripped).not.toContain("GitPick")
    expect(stripped).not.toContain("Picked")
    expect(stripped).not.toContain("✔")
  }, 30000)

  it("--verbose with --tree shows tree but no verbose metadata", async () => {
    const t = target()
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--verbose",
      "--tree",
    ])
    expect(exitCode).toBe(0)
    const stripped = stripAnsi(output)
    // --tree silences verbose output
    expect(stripped).not.toContain("clone:")
    expect(stripped).not.toContain("from:")
    // but tree still renders
    expect(stripped).toContain("deep")
    expect(stripped).toContain("nested.txt")
  }, 30000)

  it("--quiet dry-run produces no output", async () => {
    const { output, exitCode } = await run([
      "nrjdalal/picksuite/tree/main/folder",
      "--dry-run",
      "-q",
    ])
    expect(exitCode).toBe(0)
    expect(output.trim()).toBe("")
  }, 30000)

  it("--verbose dry-run shows info line but no clone metadata", async () => {
    const { output, exitCode } = await run(["nrjdalal/picksuite", "--dry-run", "--verbose"])
    expect(exitCode).toBe(0)
    const stripped = stripAnsi(output)
    expect(stripped).toContain("picksuite")
    // no clone metadata since nothing was cloned
    expect(stripped).not.toContain("clone:")
    expect(stripped).not.toContain("duration:")
  }, 30000)
})

// =====================================================================
// ENV VAR TOKENS
// =====================================================================

describe("env var token support", () => {
  it("GITHUB_TOKEN is used for shorthand URLs", async () => {
    const proc = Bun.spawn([...CLI, "nrjdalal/picksuite", "--dry-run"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GITHUB_TOKEN: "fake_github_token" },
    })
    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited
    expect(exitCode).toBe(0)
    expect(parseLine(stdout)).toContain("nrjdalal/picksuite")
  }, 30000)

  it("GH_TOKEN fallback works", async () => {
    const proc = Bun.spawn([...CLI, "nrjdalal/picksuite", "--dry-run"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "fake_gh_token" },
    })
    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited
    expect(exitCode).toBe(0)
    expect(parseLine(stdout)).toContain("nrjdalal/picksuite")
  }, 30000)

  it("URL token takes precedence over env var", async () => {
    const proc = Bun.spawn(
      [...CLI, "https://fake_url_token@github.com/nrjdalal/picksuite", "--dry-run"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GITHUB_TOKEN: "fake_env_token" },
      },
    )
    const stdout = await new Response(proc.stdout).text()
    const exitCode = await proc.exited
    expect(exitCode).toBe(0)
    expect(parseLine(stdout)).toContain("nrjdalal/picksuite")
  }, 30000)
})

// =====================================================================
// NON-TTY SPINNER
// =====================================================================

describe("non-TTY spinner suppression", () => {
  it("no spinner frames in piped output", async () => {
    const t = target()
    const { output, exitCode } = await run(["clone", "nrjdalal/picksuite/tree/main/folder", t])
    expect(exitCode).toBe(0)
    const stripped = stripAnsi(output)
    // Bun.spawn captures stdout as pipe (non-TTY), so spinner should be suppressed
    for (const frame of ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]) {
      expect(stripped).not.toContain(frame)
    }
    // But success message should still appear
    expect(stripped).toContain("Picked")
  }, 30000)
})

// =====================================================================
// SIGINT CLEANUP
// =====================================================================

describe("SIGINT temp dir cleanup", () => {
  // SIGINT is a POSIX signal — Windows does not deliver it to child processes
  it.skipIf(process.platform === "win32")(
    "cleans up temp dir on SIGINT",
    async () => {
      const { readdirSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")

      // Snapshot temp dirs before
      const before = new Set(readdirSync(tmpdir()).filter((d) => d.startsWith("picksuite-")))

      const proc = Bun.spawn(
        [...CLI, "clone", "nrjdalal/picksuite", "/tmp/gitpick-sigint-test", "-o"],
        { stdout: "pipe", stderr: "pipe" },
      )

      // Poll until a new temp dir appears (max 10s)
      let newTempDir: string | null = null
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100))
        const current = readdirSync(tmpdir()).filter(
          (d) => d.startsWith("picksuite-") && !before.has(d),
        )
        if (current.length > 0) {
          newTempDir = current[0]
          break
        }
      }

      // If we found it, kill and verify cleanup
      if (newTempDir) {
        proc.kill("SIGINT")
        await proc.exited

        // gitpick's SIGINT handler removes the temp dir, but the aborting git
        // child races with it - it can briefly re-touch the dir before it dies,
        // so poll for the dir to settle to gone rather than reading exactly once
        // (that single read is what made this flaky on CI runners).
        let after: string[] = []
        for (let i = 0; i < 50; i++) {
          after = readdirSync(tmpdir()).filter((d) => d.startsWith("picksuite-") && !before.has(d))
          if (after.length === 0) break
          await new Promise((r) => setTimeout(r, 100))
        }
        expect(after).toHaveLength(0)
      } else {
        // Clone finished before we could catch the temp dir - still valid, just skip assertion
        await proc.exited
      }
    },
    30000,
  )
})

// ---------------------------------------------------------------------------
// Interactive mode
// ---------------------------------------------------------------------------
describe("interactive mode", () => {
  it("should error on non-TTY with -i flag", async () => {
    const { output, exitCode } = await run(["nrjdalal/gitpick", "-i", "-b", "main"])
    expect(exitCode).not.toBe(0)
    expect(stripAnsi(output)).toContain("Interactive mode requires a TTY")
  })

  it("should show -i in help text", async () => {
    const { output } = await run(["--help"])
    expect(stripAnsi(output)).toContain("-i, --interactive")
  })

  // A single-file pick never opens the picker (nothing reads keys), so it can
  // run without a terminal - except `-i` refuses to start outside a TTY. This
  // shim marks stdout as a TTY and hands over to the built CLI, which keeps the
  // cases below portable to every OS the suite runs on, unlike a real pty.
  const shim = join(ARTIFACTS, "tty-shim.mjs")
  const runTTY = (args: string[]) => run(args, undefined, ["node", shim])

  beforeAll(() => {
    writeFileSync(
      shim,
      [
        `import { pathToFileURL } from "node:url"`,
        `process.stdout.isTTY = true`,
        `await import(pathToFileURL(${JSON.stringify(resolve("dist/index.mjs"))}).href)`,
      ].join("\n"),
    )
  })

  // https://github.com/nrjdalal/gitpick/issues/75 - `-i` used to scandir the
  // picked file itself and die with ENOTDIR before anything was copied.
  it("picks a blob URL as a file instead of scanning it", async () => {
    const t = target()
    const { output, exitCode } = await runTTY([
      "nrjdalal/picksuite/blob/main/folder/nested.txt",
      t,
      "-i",
    ])
    const out = stripAnsi(output)
    expect(exitCode).toBe(0)
    expect(out).not.toContain("ENOTDIR")
    expect(out).toContain("folder/nested.txt is a single file")
    expect(out).toContain("Copied 1 file")
    expect(readFileSync(join(t, "nested.txt"), "utf8").trim()).toBe("nested file")
  }, 30000)

  // Bitbucket/Codeberg `src/...` URLs (and a hand-written `tree/...` one) name a
  // file with the same URL shape as a folder, so the file is only discovered on
  // the checkout - the crash was identical there.
  it("picks a tree URL that resolves to a file", async () => {
    const t = join(target(), "file.txt")
    const { output, exitCode } = await runTTY(["nrjdalal/picksuite/tree/main/file.txt", t, "-i"])
    const out = stripAnsi(output)
    expect(exitCode).toBe(0)
    expect(out).not.toContain("ENOTDIR")
    expect(out).toContain("file.txt is a single file")
    expect(readFileSync(t, "utf8").trim()).toBe("root file")
  }, 30000)

  it("--dry-run on a single file copies nothing", async () => {
    const t = target()
    const { output, exitCode } = await runTTY([
      "nrjdalal/picksuite/blob/main/file.txt",
      t,
      "-i",
      "--dry-run",
    ])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("file.txt is a single file")
    expect(existsSync(t)).toBe(false)
  }, 30000)

  it("refuses to overwrite an existing file, then overwrites with -o", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    writeFileSync(join(t, "file.txt"), "keep me")

    const first = await runTTY(["nrjdalal/picksuite/blob/main/file.txt", t, "-i"])
    expect(first.exitCode).toBe(1)
    expect(stripAnsi(first.output)).toContain("The target file exists")
    expect(readFileSync(join(t, "file.txt"), "utf8")).toBe("keep me")

    const second = await runTTY(["nrjdalal/picksuite/blob/main/file.txt", t, "-i", "-o"])
    expect(second.exitCode).toBe(0)
    expect(readFileSync(join(t, "file.txt"), "utf8").trim()).toBe("root file")

    writeFileSync(join(t, "file.txt"), "keep me")
    const third = await runTTY(["nrjdalal/picksuite/blob/main/file.txt", t, "-i", "-f"])
    expect(third.exitCode).toBe(0)
    expect(readFileSync(join(t, "file.txt"), "utf8").trim()).toBe("root file")
  }, 90000)

  it("--tree on a single file prints just the file", async () => {
    const t = target()
    const { output, exitCode } = await runTTY([
      "nrjdalal/picksuite/blob/main/file.txt",
      t,
      "-i",
      "--tree",
    ])
    const out = stripAnsi(output)
    expect(exitCode).toBe(0)
    expect(out).toContain(TREE_BLOB_FILE)
    expect(out).not.toContain("is a single file")
  }, 30000)

  it("-q on a single file prints nothing", async () => {
    const t = target()
    const { output, exitCode } = await runTTY([
      "nrjdalal/picksuite/blob/main/file.txt",
      t,
      "-i",
      "-q",
    ])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output).trim()).toBe("")
    expect(readFileSync(join(t, "file.txt"), "utf8").trim()).toBe("root file")
  }, 30000)
})

// ---------------------------------------------------------------------------
// --init / --commit
// ---------------------------------------------------------------------------
describe("--init / --commit", () => {
  async function gitLog(cwd: string) {
    const proc = Bun.spawn(["git", "log", "--oneline"], { stdout: "pipe", cwd })
    return new Response(proc.stdout).text()
  }

  it("--help lists --init and --commit", async () => {
    const { output, exitCode } = await run(["--help"])
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("--init")
    expect(stripAnsi(output)).toContain("--commit")
  })

  it("--init initializes a git repo for a directory clone", async () => {
    const t = target()
    const { exitCode } = await run(["clone", "nrjdalal/picksuite/tree/main/folder", t, "--init"])
    expect(exitCode).toBe(0)
    expect(existsSync(join(t, ".git"))).toBe(true)
  }, 30000)

  it("--init initializes in the parent dir for a blob clone", async () => {
    const t = target()
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/blob/main/file.txt",
      join(t, "renamed.txt"),
      "--init",
    ])
    expect(exitCode).toBe(0)
    expect(existsSync(join(t, ".git"))).toBe(true)
  }, 30000)

  it("--commit creates the initial commit for a directory clone", async () => {
    const t = target()
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--commit",
      "Initial commit",
    ])
    expect(exitCode).toBe(0)
    expect(await gitLog(t)).toContain("Initial commit")
  }, 30000)

  it("--auto-commit implies --init and uses the default message", async () => {
    const t = target()
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--auto-commit",
    ])
    expect(exitCode).toBe(0)
    expect(existsSync(join(t, ".git"))).toBe(true)
    expect(await gitLog(t)).toContain("chore: gitpick'ed")
  }, 30000)

  it("a blob --commit stages ONLY the cloned file, not unrelated dir contents", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    writeFileSync(join(t, "unrelated.txt"), "should never be committed")
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/blob/main/file.txt",
      join(t, "file.txt"),
      "--commit",
      "add file",
    ])
    expect(exitCode).toBe(0)
    const proc = Bun.spawn(["git", "ls-files"], { stdout: "pipe", cwd: t })
    const tracked = await new Response(proc.stdout).text()
    expect(tracked).toContain("file.txt")
    expect(tracked).not.toContain("unrelated.txt")
  }, 30000)

  it("--init is idempotent when .git already exists", async () => {
    const t = target()
    mkdirSync(join(t, ".git"), { recursive: true })
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--init",
      "-o",
    ])
    expect(exitCode).toBe(0)
  }, 30000)

  it("an empty pick never falls back to `git add .` (pre-existing files stay untracked)", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    writeFileSync(join(t, "secret.env"), "SECRET")
    // the `ignore-all` branch carries `.gitpickignore` = `*`, so nothing is copied
    const { output, exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/ignore-all",
      t,
      "-o",
      "--commit",
      "scaffold",
    ])
    expect(exitCode).toBe(0)
    expect(existsSync(join(t, ".git"))).toBe(true) // init still ran
    expect(stripAnsi(output)).toContain("nothing was cloned") // explicit notice, not silent
    const proc = Bun.spawn(["git", "ls-files"], { stdout: "pipe", cwd: t })
    const tracked = (await new Response(proc.stdout).text()).trim()
    expect(tracked).toBe("") // nothing staged/committed — secret.env not swept in
  }, 30000)

  it("--commit surfaces git's real error when the commit fails (missing identity)", async () => {
    const t = target()
    const proc = Bun.spawn(
      [...CLI, "clone", "nrjdalal/picksuite/tree/main/folder", t, "--commit", "Init"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "",
          GIT_AUTHOR_EMAIL: "",
          GIT_COMMITTER_NAME: "",
          GIT_COMMITTER_EMAIL: "",
        },
      },
    )
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    await proc.exited
    const out = stripAnsi(stdout + stderr)
    expect(out).toContain("Skipping commit")
    expect(out).toMatch(/ident/i) // git's own reason (e.g. "empty ident name"), not a hardcoded guess
  }, 30000)

  it("refuses to init the current working directory (directory clone into '.')", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    writeFileSync(join(t, "secret.env"), "SECRET")
    // clone a folder into the cwd itself — must NOT init/commit the cwd
    const { output, exitCode } = await run(
      ["clone", "nrjdalal/picksuite/tree/main/folder", ".", "--commit", "x", "-o"],
      t,
    )
    expect(exitCode).toBe(0)
    expect(stripAnsi(output)).toContain("Skipping git init")
    expect(existsSync(join(t, ".git"))).toBe(false)
  }, 30000)

  it("a directory --commit into a pre-existing dir does not stage unrelated files", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    writeFileSync(join(t, "secret.env"), "SECRET")
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "-o",
      "--commit",
      "scaffold",
    ])
    expect(exitCode).toBe(0)
    const proc = Bun.spawn(["git", "ls-files"], { stdout: "pipe", cwd: t })
    const tracked = await new Response(proc.stdout).text()
    expect(tracked).toContain("nested.txt")
    expect(tracked).not.toContain("secret.env")
  }, 30000)

  it("skip warnings are shown under --tree (only --quiet suppresses them)", async () => {
    const t = target()
    mkdirSync(t, { recursive: true })
    // clone into the cwd itself → cwd refusal, whose notice must still show under --tree
    const { output } = await run(
      ["clone", "nrjdalal/picksuite/tree/main/folder", ".", "--init", "-o", "--tree"],
      t,
    )
    expect(stripAnsi(output)).toContain("Skipping git init")
  }, 30000)

  it("commits cloned files even when a cloned .gitignore matches them", async () => {
    const t = target()
    // the `gitignored` branch ships `.gitignore` = *.log plus a tracked debug.log
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/gitignored",
      t,
      "--commit",
      "add",
    ])
    expect(exitCode).toBe(0)
    const proc = Bun.spawn(["git", "ls-files"], { stdout: "pipe", cwd: t })
    const tracked = await new Response(proc.stdout).text()
    expect(tracked).toContain("debug.log") // force-added, not aborted by .gitignore
    expect(await gitLog(t)).toContain("add")
  }, 30000)

  it("--commit with an empty message falls back to the default", async () => {
    const t = target()
    const { exitCode } = await run([
      "clone",
      "nrjdalal/picksuite/tree/main/folder",
      t,
      "--commit",
      "",
    ])
    expect(exitCode).toBe(0)
    expect(await gitLog(t)).toContain("chore: gitpick'ed")
  }, 30000)
})
