import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { galleryRadius, type EdgeGallerySnapshot, type GalleryItem } from "../../../shared/contracts"
import { Undo2 } from "lucide-react"

interface Props {
  queueEnabled?: boolean
  webQueue?: boolean
  url: string
  song: string
  tint: string
  title: string
  artist: string
  fallback: ReactNode
}

function songIdentity({ title, artist }: Pick<GalleryItem, "title" | "artist">) {
  const canonical = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\s/、,]+/g, "")
  return canonical(title) + "\0" + canonical(artist)
}

// Keep the original play log intact. The first queue occurrence wins over
// history, then the most recent play wins over older repeats.
function uniqueSides(current: Pick<GalleryItem, "title" | "artist">, queued: GalleryItem[], played: GalleryItem[]) {
  const seen = new Set([songIdentity(current)])
  const unseen = (item: GalleryItem) => {
    const key = songIdentity(item)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }
  const upcoming = queued.filter(unseen)
  return { upcoming, history: played.filter(unseen) }
}

// The strip only browses. Playback commands belong to the transport controls.
export function CoverFlow({ url, song, tint, title, artist, fallback, queueEnabled, webQueue }: Props) {
  const [plays, setHistory] = useState<GalleryItem[]>([])
  const [queue, setQueue] = useState<GalleryItem[]>([])
  const [edge, setEdge] = useState<EdgeGallerySnapshot | null>(null)
  // Attach high-resolution art before filtering so it stays with its song.
  const { history, upcoming } = uniqueSides({ title, artist }, edge?.upcoming ?? queue,
    plays.map((item, i) => edge?.history[i] ? { ...item, artworkUrl: edge.history[i]! } : item))
  const [position, setPosition] = useState(0)
  const [turn, setTurn] = useState(0)
  const stage = useRef<HTMLDivElement>(null)
  const selected = useRef(0)
  const drag = useRef<{ id: number; x: number } | null>(null)
  const swiped = useRef(false)
  const settle = useRef<number | undefined>(undefined)

  const faceForward = useCallback(() => {
    window.clearTimeout(settle.current)
    setTurn(0)
  }, [])
  useEffect(() => () => window.clearTimeout(settle.current), [])

  useLayoutEffect(() => {
    faceForward()
    setPosition(0)
    setHistory([])
    let active = true
    void window.azoria.music.history(song).then(items => {
      if (active) setHistory(items)
    }).catch(() => {})
    return () => { active = false }
  }, [song, faceForward])

  useLayoutEffect(() => {
    setQueue([])
    setEdge(null)
    if (!song || !queueEnabled) return
    let active = true
    let timer: number
    let snapshot: EdgeGallerySnapshot | null = null
    const refresh = async () => {
      if (webQueue) {
        const result = await window.azoria.music.edgeGallery(song, snapshot?.revision ?? "").catch(() => null)
        if (!active) return
        if (result !== "unchanged") {
          snapshot = result
          setEdge(snapshot)
        }
      }
      if (!snapshot) {
        const items = await window.azoria.music.upcoming(song).catch(() => [])
        if (!active) return
        setQueue(items)
      }
      timer = window.setTimeout(refresh, snapshot?.loading ? 350 : 5000)
    }
    void refresh()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [song, queueEnabled, webQueue])

  // Index zero stays anchored to the player. Negative indices go back in time.
  const min = -history.length, max = upcoming.length
  const count = max - min + 1
  const center = Math.max(min, Math.min(max, position))
  useLayoutEffect(() => {
    selected.current = center
    if (center !== position) setPosition(center)
  }, [center, position])
  const start = Math.max(min, center - galleryRadius)
  const end = Math.min(max, center + galleryRadius)
  const span = Math.max(3, center - start, end - center)
  const preview = center < 0 ? history[-center - 1] : upcoming[center - 1]
  const wheelTilt = [60, 66, 71, 74][span - 3]
  useEffect(() => {
    const element = stage.current
    if (!element || count < 2) return
    let lastStep = -Infinity, lastEvent = -Infinity, direction = 0, accumulated = 0
    const wheel = (event: WheelEvent) => {
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (event.ctrlKey || !delta) return
      event.preventDefault()
      const next = Math.sign(delta)
      const reversed = direction !== next
      if (reversed || event.timeStamp - lastEvent > 150) accumulated = 0
      lastEvent = event.timeStamp
      direction = next
      accumulated += Math.abs(delta) * (event.deltaMode ? 32 : 1)
      if (accumulated < 24 || (!reversed && event.timeStamp - lastStep < 180)) return
      accumulated = 0
      lastStep = event.timeStamp
      const target = selected.current + next
      if (target < min || target > max) return
      selected.current = target
      setPosition(target)
      setTurn(next)
      window.clearTimeout(settle.current)
      settle.current = window.setTimeout(faceForward, 315)
    }
    element.addEventListener("wheel", wheel, { passive: false })
    return () => element.removeEventListener("wheel", wheel)
  }, [count, min, max, song, faceForward])
  const home = () => {
    faceForward()
    setPosition(0)
    stage.current?.focus({ preventScroll: true })
  }

  return <div className="cover-flow" style={{ color: tint }}>
    <div className="cover-stage" ref={stage} role="group" tabIndex={count > 1 ? 0 : -1} data-turn={turn}
      style={{ "--wheel-tilt": `-${wheelTilt}deg` } as CSSProperties}
      aria-label="左侧已播放，右侧待播放，左右键浏览，按 Home 回到当前歌曲" data-browsable={count > 1}
      onKeyDown={event => {
        if (count < 2) return
        if (event.key === "ArrowLeft") setPosition(Math.max(min, center - 1))
        else if (event.key === "ArrowRight") setPosition(Math.min(max, center + 1))
        else if (event.key === "Home" || event.key === "Escape") home()
        else return
        event.preventDefault()
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || count < 2) return
        faceForward()
        swiped.current = false
        drag.current = { id: event.pointerId, x: event.clientX }
        const target = event.target as Element
        target.setPointerCapture(event.pointerId)
      }}
      onPointerMove={event => {
        const start = drag.current
        if (!start || event.pointerId !== start.id) return
        const delta = event.clientX - start.x
        if (Math.abs(delta) < 36) return
        swiped.current = true
        setPosition(Math.max(min, Math.min(max, center - Math.sign(delta))))
        drag.current = null
      }}
      onLostPointerCapture={event => {
        if (drag.current?.id === event.pointerId) drag.current = null
      }}
      onClickCapture={event => {
        if (swiped.current && event.detail) event.stopPropagation()
        swiped.current = false
      }}>
      {Array.from({ length: end - start + 1 }, (_, slot) => {
        const index = start + slot
        const offset = index - center
        const distance = Math.abs(offset)
        const sideProgress = Math.max(0, distance - 1) / (span - 1)
        const item = index < 0 ? history[-index - 1] : upcoming[index - 1]
        const src = index === 0 ? edge?.current || url : item?.artworkUrl
        const label = item ? [index < 0 ? "已播放" : "待播放", item.title, item.artist].filter(Boolean).join(" · ")
          : title ? "当前歌曲 · " + title : "当前封面"
        return <button type="button" key={index} className="cover-photo" data-offset={offset} title={label}
          style={{
            "--fan": sideProgress,
            "--wheel-position": distance / span,
            zIndex: span + 1 - distance,
          } as CSSProperties}
          tabIndex={-1} aria-current={offset === 0 ? true : undefined}
          aria-label={offset === 0 ? label : "查看" + label}
          onClick={() => {
            setPosition(index)
            stage.current?.focus({ preventScroll: true })
          }}>
          <span className="cover-print" key={song}>
            {src ? <img src={src} alt="" draggable={false} /> : item ?
              <span className="cover-placeholder"><strong>{item.title}</strong><span>{item.artist}</span></span> : fallback}
          </span>
        </button>
      })}
    </div>
    {preview && <button className="cover-home" type="button" onClick={home} aria-label={song ? "回到当前歌曲" : "返回"}>
      <span aria-live="polite">{[center < 0 ? "已播放" : "待播放", preview.title, preview.artist].filter(Boolean).join(" · ")}</span>
      <Undo2 size={15} />{song ? "回到当前歌曲" : "返回"}
    </button>}
  </div>
}
