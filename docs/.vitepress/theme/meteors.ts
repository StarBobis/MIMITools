let animationId: number | null = null
let resizeHandler: (() => void) | null = null
let resizeRafId: number | null = null
let visibilityHandler: (() => void) | null = null
let activeCanvas: HTMLCanvasElement | null = null
let activeCleanup: (() => void) | null = null

// Full theme palette, weighted toward readable glow colors.
const COLORS = [
  '#6ECC54',
  '#D34947',
  '#018B8D',
  '#002FA7',
  '#470125',
  '#F9D46C',
  '#71E2D1',
  '#C8161D',
  '#492D22',
  '#EB5C20',
  '#0D3A69',
]

const PALETTE_LEN = COLORS.length
const PALETTE_R = new Float32Array(PALETTE_LEN)
const PALETTE_G = new Float32Array(PALETTE_LEN)
const PALETTE_B = new Float32Array(PALETTE_LEN)

for (let i = 0; i < PALETTE_LEN; i++) {
  const value = Number.parseInt(COLORS[i].slice(1), 16)
  PALETTE_R[i] = (value >> 16) & 255
  PALETTE_G[i] = (value >> 8) & 255
  PALETTE_B[i] = value & 255
}

// 预计算星星顶点
const STAR_VERTICES_X = new Float32Array(10)
const STAR_VERTICES_Y = new Float32Array(10)
{
  const angleStep = (Math.PI * 2) / 10
  const startAngle = -Math.PI / 2
  for (let i = 0; i < 10; i++) {
    const angle = startAngle + i * angleStep
    const radius = i % 2 === 0 ? 1.0 : 0.4
    STAR_VERTICES_X[i] = Math.cos(angle) * radius
    STAR_VERTICES_Y[i] = Math.sin(angle) * radius
  }
}

// 预烘焙与原 Canvas2D ctx.shadowBlur 完全一致的双通道(实体+光晕)纹理图集
const ATLAS_CELL = 256
const ATLAS_HALF = ATLAS_CELL / 2
const ATLAS_REF_SIZE = 20
const ATLAS_EXTENT_RATIO = ATLAS_HALF / ATLAS_REF_SIZE // 6.4x star radius
const BLUR_RATIOS = [1.8, 2.0, 2.2, 2.4, 2.6]
const BLUR_LAYERS = BLUR_RATIOS.length

let cachedAtlasRG: Uint8Array | null = null

function getStarAtlasRG(): Uint8Array | null {
  if (cachedAtlasRG) return cachedAtlasRG

  const scratch = document.createElement('canvas')
  scratch.width = ATLAS_CELL * 2
  scratch.height = ATLAS_CELL
  const ctx = scratch.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null

  const traceStar = (cx: number, cy: number, size: number) => {
    ctx.beginPath()
    ctx.moveTo(cx + STAR_VERTICES_X[0] * size, cy + STAR_VERTICES_Y[0] * size)
    for (let i = 1; i < 10; i++) {
      ctx.lineTo(cx + STAR_VERTICES_X[i] * size, cy + STAR_VERTICES_Y[i] * size)
    }
    ctx.closePath()
  }

  // 1) 烘焙锐利五角星实体遮罩 (Channel R)
  ctx.clearRect(0, 0, scratch.width, scratch.height)
  ctx.fillStyle = '#ffffff'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
  traceStar(ATLAS_HALF, ATLAS_HALF, ATLAS_REF_SIZE)
  ctx.fill()
  const sharpPixels = ctx.getImageData(0, 0, ATLAS_CELL, ATLAS_CELL).data
  const pixelCount = ATLAS_CELL * ATLAS_CELL
  const sharpAlpha = new Uint8Array(pixelCount)
  for (let i = 0; i < pixelCount; i++) {
    sharpAlpha[i] = sharpPixels[i * 4 + 3]
  }

  // 2) 烘焙 5 档精确 Skia 高斯光晕遮罩 (Channel G)
  const atlas = new Uint8Array(pixelCount * 2 * BLUR_LAYERS)
  for (let layer = 0; layer < BLUR_LAYERS; layer++) {
    ctx.clearRect(0, 0, scratch.width, scratch.height)
    ctx.fillStyle = '#ffffff'
    ctx.shadowColor = '#ffffff'
    ctx.shadowBlur = ATLAS_REF_SIZE * BLUR_RATIOS[layer]
    ctx.shadowOffsetX = ATLAS_CELL
    ctx.shadowOffsetY = 0
    traceStar(ATLAS_HALF, ATLAS_HALF, ATLAS_REF_SIZE)
    ctx.fill()

    const shadowPixels = ctx.getImageData(ATLAS_CELL, 0, ATLAS_CELL, ATLAS_CELL).data
    const layerOffset = layer * pixelCount * 2
    for (let i = 0; i < pixelCount; i++) {
      const dst = layerOffset + i * 2
      atlas[dst] = sharpAlpha[i]
      atlas[dst + 1] = shadowPixels[i * 4 + 3]
    }
  }

  cachedAtlasRG = atlas
  return atlas
}

// 9 floats per star instance:
// [x, y, halfExtent, rotation, r, g, b, alpha, blurLayer]
const FLOATS_PER_INSTANCE = 9

interface MeteorRenderer {
  resize(width: number, height: number): void
  render(data: Float32Array, count: number): void
  destroy(): void
}

function createWebGL2Renderer(canvas: HTMLCanvasElement): MeteorRenderer | null {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'low-power',
  })
  if (!gl) return null

  const atlasData = getStarAtlasRG()
  if (!atlasData) return null

  const vsSource = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aPosScaleRot;
layout(location = 2) in vec4 aColorAlpha;
layout(location = 3) in float aLayer;
uniform vec2 uResolution;
out vec2 vUv;
out vec4 vColorAlpha;
out float vLayer;
void main() {
  float c = cos(aPosScaleRot.w);
  float s = sin(aPosScaleRot.w);
  vec2 local = aCorner * aPosScaleRot.z;
  vec2 rotated = vec2(local.x * c - local.y * s, local.x * s + local.y * c);
  vec2 pos = aPosScaleRot.xy + rotated;
  vec2 ndc = vec2(
    (pos.x / uResolution.x) * 2.0 - 1.0,
    1.0 - (pos.y / uResolution.y) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
  vUv = aCorner * 0.5 + 0.5;
  vColorAlpha = aColorAlpha;
  vLayer = aLayer;
}`

  const fsSource = `#version 300 es
precision mediump float;
uniform mediump sampler2DArray uAtlas;
in vec2 vUv;
in vec4 vColorAlpha;
in float vLayer;
out vec4 fragColor;
void main() {
  float l0 = floor(vLayer);
  float l1 = min(l0 + 1.0, 4.0);
  float t = vLayer - l0;
  vec2 s0 = texture(uAtlas, vec3(vUv, l0)).rg;
  float shadowMask = mix(s0.g, texture(uAtlas, vec3(vUv, l1)).g, t);
  float a = vColorAlpha.a;
  float aFill = a * s0.r;
  float aShadow = a * shadowMask;
  float aOut = aFill + aShadow * (1.0 - aFill);
  fragColor = vec4(vColorAlpha.rgb * aOut, aOut);
}`

  const compile = (type: number, src: string) => {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, src)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader)
      return null
    }
    return shader
  }

  const vs = compile(gl.VERTEX_SHADER, vsSource)
  const fs = compile(gl.FRAGMENT_SHADER, fsSource)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return null
  }

  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return null
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    return null
  }

  const uResolution = gl.getUniformLocation(program, 'uResolution')
  const uAtlas = gl.getUniformLocation(program, 'uAtlas')

  const vao = gl.createVertexArray()
  const quadBuf = gl.createBuffer()
  const instanceBuf = gl.createBuffer()
  const texture = gl.createTexture()
  if (!vao || !quadBuf || !instanceBuf || !texture) {
    gl.deleteProgram(program)
    return null
  }

  gl.bindVertexArray(vao)

  // Static quad corners (TRIANGLE_STRIP)
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW
  )
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

  // Dynamic per-instance buffer
  let bufferCapacityFloats = 1024 * FLOATS_PER_INSTANCE
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuf)
  gl.bufferData(gl.ARRAY_BUFFER, bufferCapacityFloats * 4, gl.DYNAMIC_DRAW)

  const stride = FLOATS_PER_INSTANCE * 4
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 0)
  gl.vertexAttribDivisor(1, 1)

  gl.enableVertexAttribArray(2)
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 16)
  gl.vertexAttribDivisor(2, 1)

  gl.enableVertexAttribArray(3)
  gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 32)
  gl.vertexAttribDivisor(3, 1)

  // Upload 2D_ARRAY atlas texture with mipmaps
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.texImage3D(
    gl.TEXTURE_2D_ARRAY,
    0,
    gl.RG8,
    ATLAS_CELL,
    ATLAS_CELL,
    BLUR_LAYERS,
    0,
    gl.RG,
    gl.UNSIGNED_BYTE,
    atlasData
  )
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY)

  gl.useProgram(program)
  gl.uniform1i(uAtlas, 0)
  gl.enable(gl.BLEND)
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  gl.clearColor(0, 0, 0, 0)

  let curW = 1
  let curH = 1
  let wasNonEmpty = true

  return {
    resize(width: number, height: number) {
      curW = Math.max(1, width)
      curH = Math.max(1, height)
      canvas.width = curW
      canvas.height = curH
      gl.viewport(0, 0, curW, curH)
      gl.useProgram(program)
      gl.uniform2f(uResolution, curW, curH)
      wasNonEmpty = true
    },
    render(data: Float32Array, count: number) {
      if (count === 0) {
        if (wasNonEmpty) {
          gl.clear(gl.COLOR_BUFFER_BIT)
          wasNonEmpty = false
        }
        return
      }
      wasNonEmpty = true
      gl.clear(gl.COLOR_BUFFER_BIT)

      const neededFloats = count * FLOATS_PER_INSTANCE
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuf)
      if (neededFloats > bufferCapacityFloats) {
        while (bufferCapacityFloats < neededFloats) bufferCapacityFloats *= 2
        gl.bufferData(gl.ARRAY_BUFFER, bufferCapacityFloats * 4, gl.DYNAMIC_DRAW)
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.subarray(0, neededFloats))
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
    },
    destroy() {
      gl.deleteTexture(texture)
      gl.deleteBuffer(quadBuf)
      gl.deleteBuffer(instanceBuf)
      gl.deleteVertexArray(vao)
      gl.deleteProgram(program)
    },
  }
}

// 降级方案：当浏览器禁用 WebGL2 时使用预烘焙精灵表 Canvas2D（同样零实时 shadowBlur）
function createCanvas2DFallbackRenderer(canvas: HTMLCanvasElement): MeteorRenderer | null {
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const COLOR_STEPS = PALETTE_LEN * 4
  const SPRITE_SIZE = 128
  const SPRITE_HALF = SPRITE_SIZE / 2
  const SPRITE_REF = 10
  const spriteSheet = document.createElement('canvas')
  spriteSheet.width = SPRITE_SIZE * COLOR_STEPS
  spriteSheet.height = SPRITE_SIZE
  const sctx = spriteSheet.getContext('2d')
  if (!sctx) return null

  for (let i = 0; i < COLOR_STEPS; i++) {
    const pos = (i / COLOR_STEPS) * PALETTE_LEN
    const idx0 = Math.floor(pos) % PALETTE_LEN
    const idx1 = (idx0 + 1) % PALETTE_LEN
    const frac = pos - Math.floor(pos)
    const r = Math.round(PALETTE_R[idx0] + (PALETTE_R[idx1] - PALETTE_R[idx0]) * frac)
    const g = Math.round(PALETTE_G[idx0] + (PALETTE_G[idx1] - PALETTE_G[idx0]) * frac)
    const b = Math.round(PALETTE_B[idx0] + (PALETTE_B[idx1] - PALETTE_B[idx0]) * frac)
    const color = `rgb(${r}, ${g}, ${b})`
    const cx = i * SPRITE_SIZE + SPRITE_HALF
    const cy = SPRITE_HALF
    sctx.beginPath()
    sctx.moveTo(cx + STAR_VERTICES_X[0] * SPRITE_REF, cy + STAR_VERTICES_Y[0] * SPRITE_REF)
    for (let v = 1; v < 10; v++) {
      sctx.lineTo(cx + STAR_VERTICES_X[v] * SPRITE_REF, cy + STAR_VERTICES_Y[v] * SPRITE_REF)
    }
    sctx.closePath()
    sctx.fillStyle = color
    sctx.shadowColor = color
    sctx.shadowBlur = SPRITE_REF * 2.2
    sctx.fill()
  }

  let curW = 1
  let curH = 1

  return {
    resize(width: number, height: number) {
      curW = Math.max(1, width)
      curH = Math.max(1, height)
      canvas.width = curW
      canvas.height = curH
    },
    render(data: Float32Array, count: number) {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, curW, curH)
      for (let i = 0; i < count; i++) {
        const o = i * FLOATS_PER_INSTANCE
        const x = data[o]
        const y = data[o + 1]
        const halfExtent = data[o + 2]
        const rot = data[o + 3]
        const r = data[o + 4] * 255
        const g = data[o + 5] * 255
        const b = data[o + 6] * 255
        const alpha = data[o + 7]

        // 找最接近的调色板精灵索引
        let bestIdx = 0
        let bestDist = Infinity
        for (let c = 0; c < COLOR_STEPS; c++) {
          const pos = (c / COLOR_STEPS) * PALETTE_LEN
          const i0 = Math.floor(pos) % PALETTE_LEN
          const i1 = (i0 + 1) % PALETTE_LEN
          const f = pos - Math.floor(pos)
          const dr = r - (PALETTE_R[i0] + (PALETTE_R[i1] - PALETTE_R[i0]) * f)
          const dg = g - (PALETTE_G[i0] + (PALETTE_G[i1] - PALETTE_G[i0]) * f)
          const db = b - (PALETTE_B[i0] + (PALETTE_B[i1] - PALETTE_B[i0]) * f)
          const d = dr * dr + dg * dg + db * db
          if (d < bestDist) {
            bestDist = d
            bestIdx = c
          }
        }

        const cos = Math.cos(rot)
        const sin = Math.sin(rot)
        ctx.setTransform(cos, sin, -sin, cos, x, y)
        ctx.globalAlpha = alpha
        const drawSize = halfExtent * 2
        ctx.drawImage(
          spriteSheet,
          bestIdx * SPRITE_SIZE,
          0,
          SPRITE_SIZE,
          SPRITE_SIZE,
          -halfExtent,
          -halfExtent,
          drawSize,
          drawSize
        )
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.globalAlpha = 1
    },
    destroy() {
      spriteSheet.width = 0
      spriteSheet.height = 0
    },
  }
}

interface StarState {
  x: number
  y: number
  size: number
  hue: number
  alpha: number
  rotation: number
  rotationSpeed: number
  pulsePhase: number
  pulseSpeed: number
  colorSpeed: number
}

interface MeteorState {
  x: number
  y: number
  vx: number
  vy: number
  size: number
  hue: number
  dead: boolean
  head: StarState
  trail: StarState[]
}

export function initMeteorEffect() {
  if (typeof window === 'undefined') return
  if (document.getElementById('meteor-canvas')) return

  const canvas = document.createElement('canvas')
  canvas.id = 'meteor-canvas'
  canvas.style.position = 'fixed'
  canvas.style.top = '0'
  canvas.style.left = '0'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  // 放在视频背景之上 (-1) 但在内容之下
  // 视频背景通常也是 -1，但因为 canvas 是后添加的，所以会覆盖在视频上
  canvas.style.zIndex = '-1'
  canvas.style.pointerEvents = 'none'
  canvas.style.contain = 'strict'
  canvas.style.willChange = 'transform'
  document.body.appendChild(canvas)
  activeCanvas = canvas

  const renderer = createWebGL2Renderer(canvas) ?? createCanvas2DFallbackRenderer(canvas)
  if (!renderer) {
    canvas.remove()
    activeCanvas = null
    return
  }

  let width = window.innerWidth
  let height = window.innerHeight

  const applyResize = () => {
    resizeRafId = null
    width = window.innerWidth
    height = window.innerHeight
    renderer.resize(width, height)
  }

  const onResize = () => {
    if (resizeRafId !== null) return
    resizeRafId = requestAnimationFrame(applyResize)
  }

  window.addEventListener('resize', onResize, { passive: true })
  resizeHandler = onResize
  applyResize()

  // 对象池：消除每帧 GC 抖动
  const starPool: StarState[] = []
  const meteorPool: MeteorState[] = []

  const acquireStar = (
    x: number,
    y: number,
    size: number,
    hue: number,
    alpha: number
  ): StarState => {
    const s = starPool.pop() ?? {
      x: 0,
      y: 0,
      size: 0,
      hue: 0,
      alpha: 0,
      rotation: 0,
      rotationSpeed: 0,
      pulsePhase: 0,
      pulseSpeed: 0,
      colorSpeed: 0,
    }
    s.x = x
    s.y = y
    s.size = size
    s.hue = hue
    s.alpha = alpha
    s.rotation = Math.random() * Math.PI * 2
    s.rotationSpeed = (Math.random() - 0.5) * 0.035
    s.pulsePhase = Math.random() * Math.PI * 2
    s.pulseSpeed = 0.008 + Math.random() * 0.012
    s.colorSpeed = 0.004 + Math.random() * 0.006
    return s
  }

  const releaseStar = (s: StarState) => {
    if (starPool.length < 1024) starPool.push(s)
  }

  const spawnMeteor = (): MeteorState => {
    let x: number
    let y: number
    if (Math.random() < 0.6) {
      x = Math.random() * (width + height * 0.5) - height * 0.2
      y = -60
    } else {
      x = width + 60
      y = Math.random() * height
    }

    const speed = 3 + Math.random() * 4
    const angle = Math.PI / 4 + (Math.random() * 0.2 - 0.1)
    const vx = -Math.cos(angle) * speed
    const vy = Math.sin(angle) * speed
    const size = 8 + Math.random() * 8
    const hue = Math.random() * PALETTE_LEN
    const head = acquireStar(x, y, size, hue, 1)

    const m = meteorPool.pop()
    if (m) {
      m.x = x
      m.y = y
      m.vx = vx
      m.vy = vy
      m.size = size
      m.hue = hue
      m.dead = false
      m.head = head
      m.trail.length = 0
      return m
    }
    return { x, y, vx, vy, size, hue, dead: false, head, trail: [] }
  }

  const updateStar = (s: StarState, step: number) => {
    s.rotation += s.rotationSpeed * step
    s.pulsePhase += s.pulseSpeed * step
    s.hue += s.colorSpeed * step
    if (s.hue > PALETTE_LEN) s.hue -= PALETTE_LEN
  }

  // 可自动扩容的实例上传缓冲（每帧零分配）
  let instanceData = new Float32Array(1024 * FLOATS_PER_INSTANCE)
  let instanceCount = 0

  const pushStarInstance = (s: StarState) => {
    const pulse = (Math.sin(s.pulsePhase) + 1) * 0.5
    const currentAlpha = s.alpha * (0.72 + 0.28 * pulse)
    if (currentAlpha <= 0) return

    const halfExtent = s.size * ATLAS_EXTENT_RATIO
    // 视口裁剪：完全在屏幕外（含光晕范围）的星星直接跳过渲染
    if (
      s.x + halfExtent < 0 ||
      s.x - halfExtent > width ||
      s.y + halfExtent < 0 ||
      s.y - halfExtent > height
    ) {
      return
    }

    const offset = instanceCount * FLOATS_PER_INSTANCE
    if (offset + FLOATS_PER_INSTANCE > instanceData.length) {
      const grown = new Float32Array(instanceData.length * 2)
      grown.set(instanceData)
      instanceData = grown
    }

    let wrapped = s.hue % PALETTE_LEN
    if (wrapped < 0) wrapped += PALETTE_LEN
    const idx0 = wrapped | 0
    const idx1 = idx0 + 1 < PALETTE_LEN ? idx0 + 1 : 0
    const mix = wrapped - idx0

    const r = Math.round(PALETTE_R[idx0] + (PALETTE_R[idx1] - PALETTE_R[idx0]) * mix) * (1 / 255)
    const g = Math.round(PALETTE_G[idx0] + (PALETTE_G[idx1] - PALETTE_G[idx0]) * mix) * (1 / 255)
    const b = Math.round(PALETTE_B[idx0] + (PALETTE_B[idx1] - PALETTE_B[idx0]) * mix) * (1 / 255)

    instanceData[offset] = s.x
    instanceData[offset + 1] = s.y
    instanceData[offset + 2] = halfExtent
    instanceData[offset + 3] = s.rotation
    instanceData[offset + 4] = r
    instanceData[offset + 5] = g
    instanceData[offset + 6] = b
    instanceData[offset + 7] = currentAlpha
    instanceData[offset + 8] = pulse * (BLUR_LAYERS - 1)
    instanceCount++
  }

  const meteors: MeteorState[] = []
  let lastTimestamp: number | null = null

  function animate(now?: number) {
    if (!document.body.contains(canvas) || activeCanvas !== canvas) return
    if (document.hidden) {
      animationId = null
      lastTimestamp = null
      return
    }

    let step = 1
    if (typeof now === 'number') {
      if (lastTimestamp !== null) {
        const dt = now - lastTimestamp
        step = Math.abs(dt - 16.6667) < 0.8 ? 1 : Math.min(2, Math.max(0.2, dt / 16.6666667))
      }
      lastTimestamp = now
    }

    if (Math.random() < 0.04 * step) {
      meteors.push(spawnMeteor())
    }

    instanceCount = 0

    for (let i = meteors.length - 1; i >= 0; i--) {
      const m = meteors[i]
      m.x += m.vx * step
      m.y += m.vy * step
      const outOfBounds = m.y > height + 100 || m.x < -100

      m.head.x = m.x
      m.head.y = m.y
      updateStar(m.head, step)
      m.hue = m.head.hue

      if (!outOfBounds && Math.random() < 0.7 * step) {
        const trailStar = acquireStar(
          m.x,
          m.y,
          m.size * (0.2 + Math.random() * 0.3),
          m.hue,
          0.6
        )
        trailStar.rotationSpeed = (Math.random() - 0.5) * 0.025
        m.trail.push(trailStar)
      }

      const trail = m.trail
      for (let j = trail.length - 1; j >= 0; j--) {
        const p = trail[j]
        updateStar(p, step)
        p.alpha -= 0.015 * step
        p.x += m.vx * 0.2 * step
        p.y += m.vy * 0.2 * step
        if (p.alpha <= 0) {
          releaseStar(p)
          trail.splice(j, 1)
        }
      }

      if (outOfBounds && trail.length === 0) {
        m.dead = true
      }

      // 保持与原版完全一致的绘制顺序：先尾巴再头部
      for (let j = 0; j < trail.length; j++) {
        pushStarInstance(trail[j])
      }
      pushStarInstance(m.head)

      if (m.dead) {
        releaseStar(m.head)
        meteors.splice(i, 1)
        if (meteorPool.length < 64) meteorPool.push(m)
      }
    }

    renderer!.render(instanceData, instanceCount)
    animationId = requestAnimationFrame(animate)
  }

  const onVisibilityChange = () => {
    if (document.hidden) {
      if (animationId !== null) {
        cancelAnimationFrame(animationId)
        animationId = null
      }
      lastTimestamp = null
    } else if (animationId === null && activeCanvas === canvas && document.body.contains(canvas)) {
      lastTimestamp = null
      animationId = requestAnimationFrame(animate)
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  visibilityHandler = onVisibilityChange

  const onContextLost = (e: Event) => {
    e.preventDefault()
    if (animationId !== null) {
      cancelAnimationFrame(animationId)
      animationId = null
    }
    lastTimestamp = null
  }

  const onContextRestored = () => {
    if (activeCanvas !== canvas || !document.body.contains(canvas)) return
    stopMeteorEffect()
    initMeteorEffect()
  }

  canvas.addEventListener('webglcontextlost', onContextLost)
  canvas.addEventListener('webglcontextrestored', onContextRestored)

  activeCleanup = () => {
    canvas.removeEventListener('webglcontextlost', onContextLost)
    canvas.removeEventListener('webglcontextrestored', onContextRestored)
    renderer.destroy()
  }

  animate()
}

export function stopMeteorEffect() {
  if (typeof window === 'undefined') return

  if (animationId !== null) {
    cancelAnimationFrame(animationId)
    animationId = null
  }

  if (resizeRafId !== null) {
    cancelAnimationFrame(resizeRafId)
    resizeRafId = null
  }

  if (resizeHandler) {
    window.removeEventListener('resize', resizeHandler)
    resizeHandler = null
  }

  if (visibilityHandler) {
    document.removeEventListener('visibilitychange', visibilityHandler)
    visibilityHandler = null
  }

  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }

  const canvas = document.getElementById('meteor-canvas')
  if (canvas) {
    canvas.remove()
  }
  activeCanvas = null
}
