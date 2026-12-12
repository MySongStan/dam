/**
 * Development page for the interface alone: `ui-preview.html` mounts the same
 * `SceneHud` the scene uses, on a stand-in scene (`mockSceneUi.ts`), over a
 * still picture. Nothing of the 3D scene is loaded, so it opens at once.
 *
 * `?bg=<url>` sets the picture behind the interface (a screenshot of the
 * scene); without it a plain gradient stands in. `?night=1` starts in the
 * night view.
 */
import { createApp, h } from 'vue'
import '../style.css'
import SceneHud from './SceneHud.vue'
import { createMockSceneUi } from './mockSceneUi'

const query = new URLSearchParams(window.location.search)
const ui = createMockSceneUi()
if (query.get('night') === '1') ui.actions.setNight(true)
;(window as unknown as { __ui: typeof ui }).__ui = ui

const background = query.get('bg')
const root = document.getElementById('app')!
root.style.position = 'relative'
root.style.background = background
  ? `center / cover no-repeat url("${background.replace(/"/g, '%22')}")`
  : 'linear-gradient(180deg, #6f8fb3 0%, #a9bfd4 38%, #5d6b4c 52%, #2f3a2a 100%)'

createApp({ render: () => h(SceneHud, { ui }) }).mount(root)
