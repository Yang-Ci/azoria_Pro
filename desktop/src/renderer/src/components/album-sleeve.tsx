import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import { CoverFlow } from "./cover-flow"

const silver = "#b4bac9"
const reducedMotion = "(prefers-reduced-motion: reduce)"

// Sample once per decoded cover. Weight saturated colors so dark borders and
// white type don't wash out the lighting, keeping monochrome art silver.
function coverTint(image: HTMLImageElement): string {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 20
  const ctx = canvas.getContext("2d")
  if (!ctx) return silver
  ctx.drawImage(image, 0, 0, 20, 20)
  const pixels = ctx.getImageData(0, 0, 20, 20).data
  const bins = new Map<number, { weight: number; r: number; g: number; b: number }>()
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!
    const chroma = Math.max(r, g, b) - Math.min(r, g, b)
    if (pixels[i + 3]! < 160 || chroma < 24) continue
    const key = (r >> 6) * 16 + (g >> 6) * 4 + (b >> 6)
    const bin = bins.get(key) ?? { weight: 0, r: 0, g: 0, b: 0 }
    bin.weight += chroma
    bin.r += r * chroma
    bin.g += g * chroma
    bin.b += b * chroma
    bins.set(key, bin)
  }
  const best = [...bins.values()].sort((a, b) => b.weight - a.weight)[0]
  if (!best || best.weight < 600) return silver
  const scale = 224 / Math.max(best.r, best.g, best.b)
  return `rgb(${[best.r, best.g, best.b].map(value => Math.round(value * scale + 18)).join(" ")})`
}

function Vinyl({ playing }: { playing: boolean }) {
  const disc = useRef<HTMLDivElement>(null)
  const spin = useRef<Animation | null>(null)
  useEffect(() => {
    const motion = window.matchMedia(reducedMotion)
    if (!playing && !spin.current) return
    const animation = spin.current ??= disc.current!.animate(
      [{ transform: "rotate(0turn)" }, { transform: "rotate(1turn)" }],
      { duration: 16000, iterations: Infinity },
    )
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      if (motion.matches) { animation.pause(); animation.playbackRate = 0; return }
      const from = animation.playbackRate
      const target = playing ? 1 : 0
      const start = performance.now()
      if (playing) animation.play()
      const ramp = (now: number) => {
        const t = Math.min(1, Math.max(0, now - start) / 420)
        animation.updatePlaybackRate(from + (target - from) * t * (2 - t))
        if (t < 1) frame = requestAnimationFrame(ramp)
        else if (!playing) animation.pause()
      }
      ramp(start)
    }
    update()
    motion.addEventListener("change", update)
    return () => { cancelAnimationFrame(frame); motion.removeEventListener("change", update) }
  }, [playing])
  useEffect(() => () => { spin.current?.cancel(); spin.current = null }, [])
  return <div className="album-vinyl" ref={disc} aria-hidden="true" />
}

const Wave = memo(function Wave() {
  return <svg viewBox="0 0 320 320" fill="none" aria-hidden="true">
    {Array.from({ length: 54 }, (_, i) => <path key={i} stroke="currentColor" strokeWidth="1.25"
      d={`M-20 ${80+i*4} C95 ${-105+i*5}, 230 ${435-i*6}, 344 ${118+i*1.9}`} />)}
  </svg>
})

interface SleeveProps {
  gallery?: boolean
  queueEnabled?: boolean
  webQueue?: boolean
  url: string
  title: string
  artist?: string
  song: string
  playing: boolean
  onReady(): void
}

const fallback = { url: "", song: "", tint: silver }
interface Layers { current: typeof fallback; previous?: typeof fallback; revision: number }

export const AlbumSleeve = memo(function AlbumSleeve({ url, title, artist, song, playing, onReady, gallery, queueEnabled, webQueue }: SleeveProps) {
  const [{ current, previous, revision }, setLayers] = useState<Layers>({ current: fallback, revision: 0 })
  const ready = useRef(onReady)
  useLayoutEffect(() => { ready.current = onReady }, [onReady])

  useEffect(() => {
    const show = (src: string, tint: string) => {
      const motion = !window.matchMedia(reducedMotion).matches
      setLayers(({ current, revision }) => {
        // Keep a valid preview if its higher-resolution replacement is damaged.
        if (url && !src && current.song === song && current.url) return { current, revision }
        const fade = motion && !!song && !!current.song && current.url !== src
        return { current: { url: src, song, tint }, previous: fade ? current : undefined, revision: revision + 1 }
      })
      if (url) ready.current()
    }
    if (!url) {
      // A player can publish the new title a fraction before its preview.
      const timeout = window.setTimeout(() => show("", silver), song ? 360 : 0)
      return () => clearTimeout(timeout)
    }
    let cancelled = false
    const image = new Image()
    image.src = url
    void image.decode().then(() => {
      if (cancelled) return
      let tint = silver
      try { tint = coverTint(image) } catch { /* A non-readable image can still be displayed. */ }
      show(url, tint)
    }, () => {
      if (cancelled) return
      show("", silver)
    })
    return () => { cancelled = true }
  }, [url, song])

  useEffect(() => {
    if (!previous) return
    const timeout = window.setTimeout(() => setLayers(state => ({ ...state, previous: undefined })), 340)
    return () => clearTimeout(timeout)
  }, [previous])

  if (gallery) return <CoverFlow webQueue={webQueue} queueEnabled={queueEnabled}
    url={song === current.song ? current.url : ""} tint={current.tint} song={song}
    title={title} artist={artist ?? ""} fallback={<Wave />} />

  return <div className="album-sleeve" style={{ color: current.tint }}>
    <Vinyl playing={playing} />
    <div className="album-jacket">
      {current.url ? <img src={current.url} alt={`${title} 封面`} draggable={false} /> : <Wave />}
      {previous && <div className="album-outgoing" key={revision} aria-hidden="true">
        {previous.url ? <img src={previous.url} alt="" draggable={false} /> : <Wave />}
      </div>}
    </div>
  </div>
})
