import { describe, expect, it } from "bun:test"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { Readable } from "node:stream"
import { gzipSync } from "node:zlib"

import { extractTarGz } from "../bin/external/untar"

// --- a minimal tar builder (no system tar, no network) ---

function header(name: string, size: number, type: string, linkname = "", mode = 0o644): Buffer {
  const h = Buffer.alloc(512)
  h.write(name, 0, "utf8")
  h.write(mode.toString(8).padStart(7, "0") + "\0", 100, "ascii")
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii")
  h.write(type, 156, "ascii")
  if (linkname) h.write(linkname, 157, "utf8")
  // checksum: sum of all bytes with the checksum field treated as spaces
  for (let i = 148; i < 156; i++) h[i] = 0x20
  let sum = 0
  for (let i = 0; i < 512; i++) sum += h[i]
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii")
  return h
}

function entry(name: string, content = "", type = "0", linkname = "", mode = 0o644): Buffer {
  if (type === "5" || type === "2") return header(name, 0, type, linkname, mode)
  const data = Buffer.from(content)
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512)
  data.copy(padded)
  return Buffer.concat([header(name, data.length, type, "", mode), padded])
}

// A pax 'x' extended header carrying a "path=<long>" record for the next entry.
// A pax record is "<total> <body>" where <total> is the record's own byte length
// including the digits of <total> itself, so solve for it iteratively.
function paxPath(longPath: string): Buffer {
  const body = `path=${longPath}\n`
  let total = body.length + 2
  while (String(total).length + 1 + body.length !== total) {
    total = String(total).length + 1 + body.length
  }
  const data = Buffer.from(`${total} ${body}`)
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512)
  data.copy(padded)
  return Buffer.concat([header("pax_ext", data.length, "x"), padded])
}

// One pax record "<byteLen> key=value\n" (length is a byte count), and a pax 'x'
// header wrapping one or more of them - for exercising multi-record parsing.
function paxRec(key: string, value: string): Buffer {
  const body = Buffer.from(`${key}=${value}\n`, "utf8")
  let total = body.length
  while (Buffer.byteLength(`${total} `) + body.length !== total) {
    total = Buffer.byteLength(`${total} `) + body.length
  }
  return Buffer.concat([Buffer.from(`${total} `, "ascii"), body])
}

function paxRecords(...records: Buffer[]): Buffer {
  const data = Buffer.concat(records)
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512)
  data.copy(padded)
  return Buffer.concat([header("pax_ext", data.length, "x"), padded])
}

async function extract(...parts: Buffer[]) {
  const tar = Buffer.concat([...parts, Buffer.alloc(1024)]) // two zero end blocks
  const gz = gzipSync(tar)
  const dir = mkdtempSync(join(tmpdir(), "untar-"))
  const stats = await extractTarGz(Readable.from(gz), dir)
  return { dir, stats }
}

// =====================================================================

describe("extractTarGz", () => {
  it("extracts files and nested dirs, stripping the top-level dir", async () => {
    const { dir, stats } = await extract(
      entry("repo-main/", "", "5"),
      entry("repo-main/file.txt", "hello"),
      entry("repo-main/dir/", "", "5"),
      entry("repo-main/dir/nested.txt", "nested"),
    )
    expect(readFileSync(join(dir, "file.txt"), "utf8")).toBe("hello")
    expect(readFileSync(join(dir, "dir/nested.txt"), "utf8")).toBe("nested")
    expect(existsSync(join(dir, "repo-main"))).toBe(false) // stripped
    expect(stats.files).toBe(2)
    rmSync(dir, { recursive: true, force: true })
  })

  it("recreates symlinks (not regular files)", async () => {
    const { dir, stats } = await extract(
      entry("repo-main/", "", "5"),
      entry("repo-main/file.txt", "target"),
      entry("repo-main/link.txt", "", "2", "file.txt"),
    )
    expect(lstatSync(join(dir, "link.txt")).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(dir, "link.txt"))).toBe("file.txt")
    expect(stats.symlinks).toBe(1)
    rmSync(dir, { recursive: true, force: true })
  })

  it("creates a parent dir for a file even without an explicit dir entry", async () => {
    const { dir } = await extract(
      entry("repo-main/", "", "5"),
      entry("repo-main/a/b/c.txt", "deep"),
    )
    expect(readFileSync(join(dir, "a/b/c.txt"), "utf8")).toBe("deep")
    rmSync(dir, { recursive: true, force: true })
  })

  it("preserves binary content byte-for-byte", async () => {
    const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13])
    const { dir } = await extract(
      entry("repo-main/", "", "5"),
      Buffer.concat([
        header("repo-main/x.bin", bytes.length, "0"),
        (() => {
          const p = Buffer.alloc(512)
          bytes.copy(p)
          return p
        })(),
      ]),
    )
    expect([...readFileSync(join(dir, "x.bin"))]).toEqual([...bytes])
    rmSync(dir, { recursive: true, force: true })
  })

  it("applies a pax 'path' override to the following entry (long names)", async () => {
    const long = "repo-main/" + "d/".repeat(60) + "leaf.txt" // > 100 chars
    const { dir } = await extract(
      entry("repo-main/", "", "5"),
      paxPath(long),
      entry("repo-main/short-truncated-name", "long-content"),
    )
    const rel = long.split("/").slice(1).join("/")
    expect(readFileSync(join(dir, rel), "utf8")).toBe("long-content")
    rmSync(dir, { recursive: true, force: true })
  })

  it("parses a multi-record pax header past a multibyte value", async () => {
    // record 1 carries a multibyte value (byte-length != char-length); record 2
    // is the real path override. A char-indexed parser reads record 2 from the
    // wrong offset and drops the override, landing the entry at its ustar name.
    const longPath = "repo-main/deeply/nested/pax-target.txt"
    const { dir } = await extract(
      entry("repo-main/", "", "5"),
      paxRecords(paxRec("comment", "☃".repeat(20)), paxRec("path", longPath)),
      entry("repo-main/ignored-ustar-name", "hit"),
    )
    const rel = longPath.split("/").slice(1).join("/") // strip repo-main/
    expect(readFileSync(join(dir, rel), "utf8")).toBe("hit")
    rmSync(dir, { recursive: true, force: true })
  })

  it("handles entries whose data spans multiple stream chunks", async () => {
    const content = "x".repeat(5000) // larger than a 512 block, spans chunks
    const tar = Buffer.concat([
      entry("repo-main/", "", "5"),
      entry("repo-main/big.txt", content),
      entry("repo-main/after.txt", "tail"),
      Buffer.alloc(1024),
    ])
    const gz = gzipSync(tar)
    async function* pieces() {
      for (let i = 0; i < gz.length; i += 64) yield gz.subarray(i, i + 64) // 64B at a time
    }
    const dir = mkdtempSync(join(tmpdir(), "untar-"))
    const stats = await extractTarGz(Readable.from(pieces()), dir)
    expect(readFileSync(join(dir, "big.txt"), "utf8")).toBe(content)
    expect(readFileSync(join(dir, "after.txt"), "utf8")).toBe("tail")
    expect(stats.files).toBe(2)
    rmSync(dir, { recursive: true, force: true })
  })

  // The Unix exec bit does not exist on Windows (writeFile's mode is a no-op
  // there), so this guarantee is POSIX-only.
  it.skipIf(process.platform === "win32")(
    "preserves the executable bit from the tar mode",
    async () => {
      const { dir } = await extract(
        entry("repo-main/", "", "5"),
        entry("repo-main/run.sh", "#!/bin/sh\necho hi\n", "0", "", 0o755),
        entry("repo-main/plain.txt", "data", "0", "", 0o644),
      )
      expect(statSync(join(dir, "run.sh")).mode & 0o111).not.toBe(0) // some exec bit
      expect(statSync(join(dir, "plain.txt")).mode & 0o111).toBe(0) // no exec bit
      rmSync(dir, { recursive: true, force: true })
    },
  )

  it("throws on an unsupported entry type so the caller can fall back", async () => {
    // typeflag '1' = hardlink, which the untar does not handle
    await expect(
      extract(entry("repo-main/", "", "5"), entry("repo-main/hard", "", "1", "file.txt")),
    ).rejects.toThrow(/unsupported entry type/)
  })

  it("throws on a truncated archive (incomplete final entry)", async () => {
    // a valid gzip wrapping a tar whose final header claims 100 bytes but only
    // 10 follow (no end-of-archive blocks) - gunzip ends clean, but the entry is
    // incomplete, so the caller must fall back rather than report a partial pick.
    const gz = gzipSync(
      Buffer.concat([
        entry("repo-main/", "", "5"),
        header("repo-main/cut.txt", 100, "0"),
        Buffer.alloc(10),
      ]),
    )
    const dir = mkdtempSync(join(tmpdir(), "untar-"))
    await expect(extractTarGz(Readable.from(gz), dir)).rejects.toThrow(/truncated/)
    rmSync(dir, { recursive: true, force: true })
  })

  it("throws when the archive ends without an end-of-archive marker", async () => {
    // complete entries but no trailing zero blocks - a tar cut on an entry
    // boundary would otherwise return success with later entries silently dropped.
    const gz = gzipSync(
      Buffer.concat([entry("repo-main/", "", "5"), entry("repo-main/a.txt", "hi")]),
    )
    const dir = mkdtempSync(join(tmpdir(), "untar-"))
    await expect(extractTarGz(Readable.from(gz), dir)).rejects.toThrow(/truncated/)
    rmSync(dir, { recursive: true, force: true })
  })

  it("refuses a path-traversal entry (tar-slip)", async () => {
    // a git archive can't encode this, but the extractor must not write outside
    // destDir for a crafted archive - it throws so the caller falls back to clone.
    await expect(
      extract(entry("repo-main/", "", "5"), entry("repo-main/../escape.txt", "pwned")),
    ).rejects.toThrow(/unsafe path/)
  })

  it.each([
    ".git",
    ".GIT",
    ".Git",
    "git~1",
    "GIT~1",
    ".git.",
    ".git ",
    ".git . .",
    "git~1.",
    "git~1 ",
    ".git:part",
    ".git\\part",
    ".g\u200cit",
    "\ufeff.git",
    ".git\u202e",
    ".gi\u206at",
  ])("refuses the name %j, which git keeps for itself", async (name) => {
    const refused = (...parts: Buffer[]) => expect(extract(...parts)).rejects.toThrow(/unsafe path/)
    await refused(entry("repo-main/" + name, "text"))
    await refused(entry("repo-main/" + name + "/", "", "5"))
    await refused(entry("repo-main/" + name, "", "2", "file.txt"))
    await refused(entry("repo-main/dir/" + name + "/config", "text"))
  })

  it("keeps the names that only look like it", async () => {
    const names = [
      ".gitattributes",
      ".github/file.txt",
      ".gitignore",
      ".gitkeep",
      ".gitmodules",
      "a.git",
      "git",
      "git~10",
      "git~2",
      "x.git/file.txt",
    ]
    const { dir, stats } = await extract(...names.map((name) => entry("repo-main/" + name, "text")))
    expect(stats.files).toBe(names.length)
    for (const name of names) expect(readFileSync(join(dir, name), "utf8")).toBe("text")
    rmSync(dir, { recursive: true, force: true })
  })

  it("refuses an absolute name", async () => {
    await expect(extract(entry("repo-main//note.txt", "text"))).rejects.toThrow(/unsafe path/)
  })

  it.each([
    "..\\..\\note.txt",
    "dir/..\\..\\note.txt",
    "dir\\note.txt",
    "C:note.txt",
    "note.txt:part",
  ])("refuses the name %p under Windows path rules", async (name) => {
    const dir = mkdtempSync(join(tmpdir(), "untar-"))
    const gz = gzipSync(Buffer.concat([entry("repo-main/" + name, "text"), Buffer.alloc(1024)]))
    // On Windows the default is what a pick uses, so let it hold the rule there.
    const sep = process.platform === "win32" ? undefined : win32.sep
    await expect(extractTarGz(Readable.from(gz), dir, 1, sep)).rejects.toThrow(/unsafe path/)
    expect(readdirSync(dir)).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })

  it.skipIf(process.platform === "win32")(
    "keeps a backslash or a colon in a name under POSIX path rules",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "untar-"))
      const gz = gzipSync(
        Buffer.concat([
          entry("repo-main/a\\b.txt", "one"),
          entry("repo-main/a:b.txt", "two"),
          Buffer.alloc(1024),
        ]),
      )
      await extractTarGz(Readable.from(gz), dir)
      expect(readdirSync(dir).sort()).toEqual(["a:b.txt", "a\\b.txt"])
      rmSync(dir, { recursive: true, force: true })
    },
  )

  // The first pair is one path on every disk, the second on a case-insensitive one.
  describe.each([
    ["item", "item"],
    ["Item", "item"],
  ])("a link %p and an entry %p", (link, name) => {
    const setup = () => {
      const root = mkdtempSync(join(tmpdir(), "untar-"))
      const beside = join(root, "beside")
      const dest = join(root, "dest")
      mkdirSync(beside)
      mkdirSync(dest)
      writeFileSync(join(beside, "kept.txt"), "kept")
      const unpack = (...parts: Buffer[]) =>
        extractTarGz(Readable.from(gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))), dest)
      return { root, beside, dest, unpack }
    }

    it("puts a folder's file in the folder", async () => {
      const { root, beside, dest, unpack } = setup()
      await unpack(
        entry("repo-main/" + link, "", "2", beside),
        entry("repo-main/" + name + "/new.txt", "new"),
      )
      expect(readFileSync(join(dest, name, "new.txt"), "utf8")).toBe("new")
      expect(readdirSync(beside)).toEqual(["kept.txt"])
      rmSync(root, { recursive: true, force: true })
    })

    it("puts a file's text in the file", async () => {
      const { root, beside, dest, unpack } = setup()
      await unpack(
        entry("repo-main/" + link, "", "2", join(beside, "kept.txt")),
        entry("repo-main/" + name, "new"),
      )
      expect(readFileSync(join(dest, name), "utf8")).toBe("new")
      expect(readFileSync(join(beside, "kept.txt"), "utf8")).toBe("kept")
      rmSync(root, { recursive: true, force: true })
    })

    it("puts a folder's folder in the folder", async () => {
      const { root, beside, dest, unpack } = setup()
      await unpack(
        entry("repo-main/" + link, "", "2", beside),
        entry("repo-main/" + name + "/sub/", "", "5"),
      )
      expect(readdirSync(join(dest, name))).toEqual(["sub"])
      expect(readdirSync(beside)).toEqual(["kept.txt"])
      rmSync(root, { recursive: true, force: true })
    })

    it("puts a folder's link in the folder", async () => {
      const { root, beside, dest, unpack } = setup()
      await unpack(
        entry("repo-main/" + link, "", "2", beside),
        entry("repo-main/" + name + "/link.txt", "", "2", "new.txt"),
      )
      expect(lstatSync(join(dest, name)).isDirectory()).toBe(true)
      expect(readdirSync(beside)).toEqual(["kept.txt"])
      rmSync(root, { recursive: true, force: true })
    })
  })

  it("makes no link from an archive that is cut short", async () => {
    const dir = mkdtempSync(join(tmpdir(), "untar-"))
    const gz = gzipSync(entry("repo-main/link.txt", "", "2", "file.txt"))
    await expect(extractTarGz(Readable.from(gz), dir)).rejects.toThrow(/truncated/)
    expect(readdirSync(dir)).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })

  it("rejects (does not hang) when the source stream errors mid-download", async () => {
    // `.pipe()` won't forward a source error to gunzip; without the explicit
    // forward this would hang the async iterator instead of rejecting. The 5s
    // timeout turns a regression (hang) into a fast failure.
    const dir = mkdtempSync(join(tmpdir(), "untar-"))
    const src = new Readable({ read() {} })
    queueMicrotask(() => src.destroy(new Error("connection reset")))
    await expect(extractTarGz(src, dir)).rejects.toThrow()
    rmSync(dir, { recursive: true, force: true })
  }, 5000)
})
