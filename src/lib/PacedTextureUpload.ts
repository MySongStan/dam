import * as THREE from 'three/webgpu'

/**
 * Puts large compressed textures on the GPU a little at a time.
 *
 * three.js uploads a texture the first time something draws with it: every
 * mip level in one go, inside that frame. One 8192² terrain map is ~45 MB with
 * its mips, a model has six of them, and once too much upload data is queued
 * the browser holds the page until the GPU process has caught up. That was the
 * freeze when the high-definition terrain replaced the preview.
 *
 * Here the GPU texture is created empty and filled over many frames, a few
 * megabytes per frame, never queueing more than a set amount the GPU process
 * has not answered for yet. Nothing shows the texture until `upload()`
 * resolves, so the later swap finds it already there.
 *
 * The largest levels go through a staging buffer: a partial `writeTexture`
 * makes the browser clear the whole level first, which costs as much as
 * writing it in one piece. Buffer writes can be cut anywhere, and the final
 * buffer-to-texture copy stays on the GPU.
 */
export interface PacedTextureUploader {
  /** Resolves when every texture given is on the GPU. Never rejects. */
  upload(textures: Iterable<THREE.Texture>): Promise<void>
  /** Call once per rendered frame. */
  update(): void
  /** Textures not fully on the GPU yet. */
  readonly pending: number
  dispose(): void
}

export interface PacedTextureUploadOptions {
  /** Most bytes handed to the GPU in one frame. */
  bytesPerFrame?: number
  /** Most bytes sent that the GPU process has not answered for yet. */
  bytesInFlight?: number
}

type Step = { bytes: number; run: (device: GPUDevice) => void }

type Job = {
  texture: THREE.Texture
  /** Null until its turn comes. */
  steps: Step[] | null
  next: number
  /** Staging buffers to release if the job is dropped half way. */
  buffers: Set<GPUBuffer>
  failed: boolean
  promise: Promise<void>
  resolve: () => void
}

type Mip = { data: ArrayBufferView; width: number; height: number }

type BackendLike = {
  isWebGPUBackend?: boolean
  device?: GPUDevice
  has(object: object): boolean
  get(object: object): { texture?: GPUTexture }
}

/** Block size and bytes per block of the compressed formats the loaders produce. */
function blockInfo(format: string): { width: number; height: number; bytes: number } | null {
  if (/^bc[1-7]-/.test(format)) {
    return { width: 4, height: 4, bytes: /^bc[14]-/.test(format) ? 8 : 16 }
  }
  if (/^etc2-rgb8unorm|^etc2-rgb8a1unorm|^eac-r11/.test(format)) return { width: 4, height: 4, bytes: 8 }
  if (/^etc2-rgba8unorm|^eac-rg11/.test(format)) return { width: 4, height: 4, bytes: 16 }
  const astc = /^astc-(\d+)x(\d+)-/.exec(format)
  if (astc) return { width: Number(astc[1]), height: Number(astc[2]), bytes: 16 }
  return null
}

export function createPacedTextureUploader(
  renderer: THREE.WebGPURenderer,
  options: PacedTextureUploadOptions = {}
): PacedTextureUploader {
  // The top level of an 8192² map is 32 MB: four frames of it.
  const bytesPerFrame = options.bytesPerFrame ?? 9 * 1024 * 1024
  // Chrome stalls the page somewhere past 250 MB of queued upload data.
  const bytesInFlight = options.bytesInFlight ?? 96 * 1024 * 1024
  const chunkBytes = 8 * 1024 * 1024

  const backend = renderer.backend as unknown as BackendLike
  const device = backend.isWebGPUBackend === true ? backend.device ?? null : null

  /** Waiting to send, head first. */
  const queue: Job[] = []
  /** Every job not resolved yet, including those only waiting for the GPU's confirmation. */
  const active = new Map<THREE.Texture, Job>()
  /** Sent, and not yet answered for by the GPU process. */
  let inFlight = 0
  let disposed = false

  /** Lets three.js upload it the usual way: one slow frame, always right. */
  function uploadWhole(texture: THREE.Texture) {
    try {
      renderer.initTexture(texture)
    } catch (err) {
      console.warn('贴图预上传失败，改为首次绘制时上传', err)
    }
  }

  /**
   * Creates the GPU texture without its data and lists the writes that fill
   * it. Null: this texture cannot be paced. Empty: nothing left to do.
   */
  function plan(texture: THREE.Texture, buffers: Set<GPUBuffer>): Step[] | null {
    if (!device) return null
    const compressed = texture as THREE.CompressedTexture
    if (
      compressed.isCompressedTexture !== true ||
      (texture as { isCompressedArrayTexture?: boolean }).isCompressedArrayTexture === true ||
      (texture as { isCubeTexture?: boolean }).isCubeTexture === true ||
      texture.version === 0
    ) {
      return null
    }
    const mips = compressed.mipmaps as unknown as Mip[]
    if (!Array.isArray(mips) || mips.length === 0 || mips.some((mip) => !mip?.data)) return null
    let total = 0
    for (const mip of mips) total += mip.data.byteLength
    // Small ones are not worth the bookkeeping.
    if (total <= bytesPerFrame) return null
    // Already there (shared with something on screen).
    if (backend.has(texture) && backend.get(texture).texture) return []

    // three.js creates the texture and skips the upload while the data counts as not ready.
    const source = texture.source
    const ready = source.dataReady
    source.dataReady = false
    try {
      renderer.initTexture(texture)
    } finally {
      source.dataReady = ready
    }
    const gpuTexture = backend.get(texture).texture
    const block = gpuTexture ? blockInfo(gpuTexture.format) : null
    const fits =
      !!gpuTexture &&
      !!block &&
      gpuTexture.mipLevelCount === mips.length &&
      gpuTexture.depthOrArrayLayers === 1 &&
      mips.every(
        (mip) =>
          mip.data.byteLength ===
          Math.ceil(mip.width / block.width) * Math.ceil(mip.height / block.height) * block.bytes
      )
    if (!gpuTexture || !block || !fits) {
      // The texture exists but is empty: have three.js fill it.
      texture.needsUpdate = true
      return null
    }

    const steps: Step[] = []
    // Small levels first: they share a frame.
    for (let level = mips.length - 1; level >= 0; level--) {
      const mip = mips[level]
      const data = mip.data as Uint8Array
      const columns = Math.ceil(mip.width / block.width)
      const rows = Math.ceil(mip.height / block.height)
      const bytesPerRow = columns * block.bytes
      const size = { width: columns * block.width, height: rows * block.height, depthOrArrayLayers: 1 }
      const layout = { offset: 0, bytesPerRow, rowsPerImage: rows }
      const bytes = data.byteLength

      // Buffer-to-texture copies need rows of a multiple of 256 bytes.
      if (bytes <= chunkBytes || bytesPerRow % 256 !== 0 || data.BYTES_PER_ELEMENT !== 1) {
        steps.push({
          bytes,
          run: (gpu) => gpu.queue.writeTexture({ texture: gpuTexture, mipLevel: level }, data, layout, size)
        })
        continue
      }

      let staging: GPUBuffer | null = null
      const rowsPerChunk = Math.max(1, Math.floor(chunkBytes / bytesPerRow))
      for (let row = 0; row < rows; row += rowsPerChunk) {
        const offset = row * bytesPerRow
        const length = Math.min(rowsPerChunk, rows - row) * bytesPerRow
        const last = row + rowsPerChunk >= rows
        steps.push({
          bytes: length,
          run: (gpu) => {
            if (!staging) {
              staging = gpu.createBuffer({
                size: bytes,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
              })
              buffers.add(staging)
            }
            gpu.queue.writeBuffer(staging, offset, data, offset, length)
            if (!last) return
            const encoder = gpu.createCommandEncoder()
            encoder.copyBufferToTexture({ buffer: staging, ...layout }, { texture: gpuTexture, mipLevel: level }, size)
            gpu.queue.submit([encoder.finish()])
            // Takes effect once the copy above has run.
            staging.destroy()
            buffers.delete(staging)
            staging = null
          }
        })
      }
    }
    return steps
  }

  function settle(job: Job) {
    for (const buffer of job.buffers) buffer.destroy()
    job.buffers.clear()
    active.delete(job.texture)
    job.resolve()
  }

  function upload(textures: Iterable<THREE.Texture>): Promise<void> {
    const waits: Promise<void>[] = []
    for (const texture of new Set(textures)) {
      if (!texture || disposed) continue
      let job = active.get(texture)
      if (!job) {
        let resolve = () => {}
        const promise = new Promise<void>((done) => {
          resolve = done
        })
        job = { texture, steps: null, next: 0, buffers: new Set(), failed: false, promise, resolve }
        active.set(texture, job)
        queue.push(job)
      }
      waits.push(job.promise)
    }
    return Promise.all(waits).then(() => undefined)
  }

  function update() {
    if (disposed || queue.length === 0) return
    const job = queue[0]

    // Planned when its turn comes, so only one unfilled GPU texture exists at a time.
    if (job.steps === null) {
      let steps: Step[] | null = null
      try {
        steps = plan(job.texture, job.buffers)
      } catch (err) {
        console.warn('贴图分帧上传不可用，改为整张上传', err)
      }
      if (steps === null || steps.length === 0) {
        if (steps === null) uploadWhole(job.texture)
        queue.shift()
        settle(job)
        return
      }
      job.steps = steps
      // Creating the texture was this frame's share.
      return
    }
    if (!device) return

    const steps = job.steps
    // Wait while the GPU process still has too much of ours to get through.
    if (
      !job.failed &&
      job.next < steps.length &&
      inFlight > 0 &&
      inFlight + steps[job.next].bytes > bytesInFlight
    ) {
      return
    }

    let sent = 0
    device.pushErrorScope('validation')
    while (job.next < steps.length && !job.failed) {
      const step = steps[job.next]
      if (sent > 0 && sent + step.bytes > bytesPerFrame) break
      try {
        step.run(device)
        sent += step.bytes
        job.next += 1
      } catch (err) {
        console.warn('贴图分帧上传出错，改为整张上传', err)
        job.failed = true
      }
    }
    const last = job.failed || job.next >= steps.length
    if (last) queue.shift()

    inFlight += sent
    // The answer comes back once the GPU process has got through everything sent so far.
    const answered = device.popErrorScope().then(
      (error) => {
        if (!error) return
        console.warn('贴图分帧上传被 GPU 拒绝，改为整张上传', error.message)
        job.failed = true
      },
      () => {}
    )
    void answered.then(() => {
      inFlight -= sent
      if (disposed) return
      if (job.failed) {
        // Whatever went wrong, the usual upload still gives the right picture.
        const at = queue.indexOf(job)
        if (at >= 0) queue.splice(at, 1)
        if (active.get(job.texture) !== job) return
        job.texture.needsUpdate = true
        uploadWhole(job.texture)
        settle(job)
      } else if (last) {
        settle(job)
      }
    })
  }

  return {
    upload,
    update,
    get pending() {
      return active.size
    },
    dispose() {
      disposed = true
      queue.length = 0
      for (const job of [...active.values()]) settle(job)
    }
  }
}
