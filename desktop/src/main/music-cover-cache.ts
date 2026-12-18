import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"

export interface CatalogMetadata { durationMs: number; artworkUrl: string }

const maxEntryBytes = 3 * 1024 * 1024 // 2 MiB image after base64 encoding, plus metadata
const entryName = /^[0-9a-f]{64}\.json$/
const digest = (value: string) => createHash("sha256").update(value).digest("hex")

/** Only successful catalog covers are persisted. A cache failure is always a miss. */
export class MusicCoverCache {
  constructor(private readonly folder: string, private readonly limitBytes = 64 * 1024 * 1024) {}

  private file(identity: string) {
    return path.join(this.folder, digest(identity) + ".json")
  }

  async read(identity: string): Promise<CatalogMetadata | null> {
    const file = this.file(identity)
    try {
      if ((await stat(file)).size > maxEntryBytes) return null
      const { durationMs, artworkUrl, checksum } = JSON.parse(await readFile(file, "utf8"))
      if (typeof artworkUrl !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(artworkUrl)
        || digest(artworkUrl) !== checksum || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 86_400_000) return null
      const now = new Date()
      void utimes(file, now, now).catch(() => {})
      return { durationMs, artworkUrl }
    } catch { return null }
  }

  async write(identity: string, metadata: CatalogMetadata): Promise<void> {
    if (!metadata.artworkUrl) return
    const file = this.file(identity)
    const temp = file + "." + randomUUID() + ".tmp"
    try {
      const content = JSON.stringify({ ...metadata, checksum: digest(metadata.artworkUrl) })
      if (Buffer.byteLength(content) > Math.min(maxEntryBytes, this.limitBytes)) return
      await mkdir(this.folder, { recursive: true, mode: 0o700 })
      await writeFile(temp, content, { mode: 0o600 })
      await rename(temp, file)
      await this.trim()
    } catch {
      await unlink(temp).catch(() => {})
    }
  }

  private async trim() {
    const names = (await readdir(this.folder)).filter(name => entryName.test(name))
    const files = await Promise.all(names.map(async name => {
      const file = path.join(this.folder, name)
      const { mtimeMs, size } = await stat(file)
      return { file, mtimeMs, size }
    }))
    let bytes = 0
    for (const entry of files.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      bytes += entry.size
      if (bytes > this.limitBytes) await unlink(entry.file).catch(() => {})
    }
  }
}
