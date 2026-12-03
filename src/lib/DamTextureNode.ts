import {
  RepeatWrapping,
  TextureLoader,
  type Texture,
  type Vector2,
  SRGBColorSpace,
  NoColorSpace
} from 'three'
import { Fn, texture } from 'three/tsl'
import type { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'

let ktx2Loader: KTX2Loader | null = null
const textureLoader = new TextureLoader()
const textureCache = new Map<string, Texture>()

const DAM_ALBEDO_URLS = [
  '/textures/dam/SM_MSSK_HP_24_2_2_Tex.ktx2',
  '/textures/dam/Snipaste_2024-05-27_14-05-30.ktx2'
]
const DAM_DATA_URLS = ['/textures/dam/Snipaste_2024-06-27_17-07-21.ktx2']

/** Wire the shared KTX2Loader from the scene boot path. */
export function setDamKtx2Loader(loader: KTX2Loader | null) {
  ktx2Loader = loader
  if (!loader) textureCache.clear()
}

function resolveUrl(url: string): string {
  let resolved = url
  if (resolved.startsWith('./')) resolved = resolved.slice(1)
  if (!resolved.startsWith('/')) resolved = `/${resolved}`
  if (/\.png$/i.test(resolved)) resolved = resolved.replace(/\.png$/i, '.ktx2')
  return resolved
}

/** Prefetch dam KTX2 maps before material intervention runs. */
export async function preloadDamTextures(): Promise<void> {
  if (!ktx2Loader) return
  await Promise.all([
    ...DAM_ALBEDO_URLS.map(async (url) => {
      if (textureCache.has(url)) return
      const map = await ktx2Loader!.loadAsync(url)
      map.colorSpace = SRGBColorSpace
      textureCache.set(url, map)
    }),
    ...DAM_DATA_URLS.map(async (url) => {
      if (textureCache.has(url)) return
      const map = await ktx2Loader!.loadAsync(url)
      map.colorSpace = NoColorSpace
      textureCache.set(url, map)
    })
  ])
}

export function createDamTexture(url: string, opts?: { colorSpace?: 'srgb' | 'linear' }) {
  const resolved = resolveUrl(url)
  const cached = textureCache.get(resolved)
  if (cached) return { texture: cached }

  // Fallback when preload hasn't run (or KTX2 missing): load PNG sibling.
  const fallback = resolved.replace(/\.ktx2$/i, '.PNG')
  const map = textureLoader.load(fallback)
  map.colorSpace = opts?.colorSpace === 'srgb' ? SRGBColorSpace : NoColorSpace
  return { texture: map }
}

export function createTextureNode(
  url: string,
  repeat: Vector2,
  opts?: { colorSpace?: 'srgb' | 'linear' }
) {
  // Default to sRGB for albedo-style nodes; pass colorSpace:'linear' for normals.
  const { texture: colortexture } = createDamTexture(url, {
    colorSpace: opts?.colorSpace ?? 'srgb'
  })
  colortexture.repeat.copy(repeat)
  colortexture.wrapS = RepeatWrapping
  colortexture.wrapT = RepeatWrapping
  const colorNode = Fn(() => texture(colortexture))()
  return {
    colorNode,
    colortexture
  }
}
