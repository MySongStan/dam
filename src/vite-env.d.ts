/// <reference types="vite/client" />
/// <reference types="@webgpu/types" />

import type { IntakeTowerApi } from './lib/TowerLayerReveal'

declare global {
  interface Window {
    /** Intake tower floors. `intakeTower.play()` stacks them from the bottom. */
    intakeTower?: IntakeTowerApi
  }
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}
