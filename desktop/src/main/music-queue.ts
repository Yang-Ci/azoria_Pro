import { execFile } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { canPreviewQueue, galleryRadius, type GalleryItem, type MusicTrack } from "../shared/contracts"

const run = promisify(execFile)
const root = "/org/mpris/MediaPlayer2"
const trackList = "org.mpris.MediaPlayer2.TrackList"
type Metadata = Record<string, { data: unknown }>

async function query(player: string, action: string, ...args: string[]) {
  const { stdout } = await run("busctl", [
    "--user", "--json=short", "--timeout=1s", "--auto-start=no", action,
    "org.mpris.MediaPlayer2." + player, root, trackList, ...args,
  ], { timeout: 1500, maxBuffer: 2 * 1024 * 1024 })
  return JSON.parse(stdout).data
}

// Only use artwork supplied locally by the player. Do not follow arbitrary
// network URLs or substitute a different song from the artwork cache.
async function artwork(url: unknown, thumbnail: (url: string) => string) {
  if (typeof url !== "string") return ""
  try {
    if (url.startsWith("data:image/")) return thumbnail(url)
    if (!url.startsWith("file:///")) return ""
    const file = fileURLToPath(url)
    const info = await stat(file)
    if (!info.isFile() || info.size > 6 * 1024 * 1024) return ""
    const bytes = await readFile(file)
    const type = bytes[0] === 0xff && bytes[1] === 0xd8 ? "jpeg"
      : bytes[0] === 0x89 && bytes.toString("ascii", 1, 4) === "PNG" ? "png"
      : bytes.toString("ascii", 8, 12) === "WEBP" ? "webp" : ""
    return type ? thumbnail("data:image/" + type + ";base64," + bytes.toString("base64")) : ""
  } catch { return "" }
}

export async function upcomingTracks(track: MusicTrack, thumbnail: (url: string) => string): Promise<GalleryItem[]> {
  if (process.platform !== "linux" || !canPreviewQueue(track)) return []
  const player = track.sourceAppId
  const current = track.trackId.replace(/^['"]|['"]$/g, "")
  if (!/^[\w.-]+$/.test(player) || !current.startsWith("/") || current === root + "/TrackList/NoTrack") return []
  try {
    const tracks: unknown = await query(player, "get-property", "Tracks")
    if (!Array.isArray(tracks)) return []
    const index = tracks.indexOf(current)
    if (index < 0 || index !== tracks.lastIndexOf(current)) return []
    // A TrackList can be partial. Never wrap past its last reported item.
    const ids = tracks.slice(index + 1, index + 1 + galleryRadius)
    if (!ids.length || ids.some(id => typeof id !== "string" || !id.startsWith("/"))) return []
    const [rows] = await query(player, "call", "GetTracksMetadata", "ao", String(ids.length), ...ids)
    if (!Array.isArray(rows)) return []
    const byId = new Map(rows.map((row: Metadata) => [row["mpris:trackid"]?.data, row]))
    const items: GalleryItem[] = []
    for (const id of ids) {
      const row = byId.get(id)
      const title = row?.["xesam:title"]?.data
      if (!row || typeof title !== "string" || !title.trim()) break
      const artists = row["xesam:artist"]?.data
      items.push({
        title: title.trim(),
        artist: Array.isArray(artists) ? artists.filter(a => typeof a === "string").join(" / ") : "",
        artworkUrl: await artwork(row["mpris:artUrl"]?.data, thumbnail),
      })
    }
    return items
  } catch { return [] } // Most browser sessions do not expose TrackList.
}
