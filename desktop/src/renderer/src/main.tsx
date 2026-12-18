import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import App from "./App"
import { MiniPlayer } from "./mini-player"
import { Island } from "./island"
import "./index.css"
import "./desktop.css"
import "./workspace.css"
import "./island.css"

const mini = location.hash === "#mini-player"
if (mini) document.documentElement.classList.add("mini-document")
const isIsland = location.hash === "#island"
if (isIsland) document.documentElement.classList.add("island-document")
createRoot(document.getElementById("root")!).render(<StrictMode>{mini ? <MiniPlayer /> : isIsland ? <Island /> : <App />}</StrictMode>)
