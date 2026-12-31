// .vitepress/config.mts
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitepress'
import { nav } from './configs/nav.mts'
import { sidebar } from './configs/sidebar.mts'
import { tabsMarkdownPlugin } from 'vitepress-plugin-tabs'
import katexPlugin from './katex-compat.js'

const DOCS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
interface ImageMeta {
  width: number
  height: number
  opaque: boolean
}
const imageMetaCache = new Map<string, ImageMeta | null>()

function checkPngOpaque(buf: Buffer, width: number, height: number, colorType: number): boolean {
  // 灰度(0)与真彩色(2)在无 tRNS 块时必然完全不透明
  let pos = 8
  const idats: Buffer[] = []
  let hasTrns = false
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'tRNS') hasTrns = true
    else if (type === 'IDAT') idats.push(data)
    else if (type === 'IEND') break
  }
  if (colorType === 0 || colorType === 2) return !hasTrns
  if (colorType === 3) return !hasTrns
  if (colorType !== 4 && colorType !== 6) return false

  // colorType 4 (GA) / 6 (RGBA): 检查是否存在任意 alpha < 255 的像素
  try {
    const bpp = colorType === 6 ? 4 : 2
    const raw = zlib.inflateSync(Buffer.concat(idats))
    const stride = width * bpp
    const prev = Buffer.alloc(stride)
    const curr = Buffer.alloc(stride)
    let src = 0
    for (let y = 0; y < height; y++) {
      const filter = raw[src++]
      for (let x = 0; x < stride; x++) {
        const byte = raw[src++]
        const a = x >= bpp ? curr[x - bpp] : 0
        const b = prev[x]
        const c = x >= bpp ? prev[x - bpp] : 0
        let val = byte
        if (filter === 1) val = (byte + a) & 255
        else if (filter === 2) val = (byte + b) & 255
        else if (filter === 3) val = (byte + ((a + b) >> 1)) & 255
        else if (filter === 4) {
          const p = a + b - c
          const pa = Math.abs(p - a)
          const pb = Math.abs(p - b)
          const pc = Math.abs(p - c)
          val = (byte + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
        }
        curr[x] = val
        if ((x % bpp) === bpp - 1 && val < 255) {
          return false
        }
      }
      curr.copy(prev)
    }
    return true
  } catch {
    return false
  }
}

function readImageMeta(filePath: string): ImageMeta | null {
  if (imageMetaCache.has(filePath)) return imageMetaCache.get(filePath) ?? null
  let result: ImageMeta | null = null
  try {
    const buf = fs.readFileSync(filePath)
    const bytesRead = buf.length
    // PNG: 8-byte signature + IHDR width/height/colorType
    if (bytesRead >= 26 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const width = buf.readUInt32BE(16)
      const height = buf.readUInt32BE(20)
      const bitDepth = buf[24]
      const colorType = buf[25]
      const interlace = buf[28]
      const opaque = bitDepth === 8 && interlace === 0
        ? checkPngOpaque(buf, width, height, colorType)
        : false
      result = { width, height, opaque }
    } else if (bytesRead >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      // GIF
      result = { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), opaque: false }
    } else if (bytesRead >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      // JPEG 始终不透明
      let offset = 2
      while (offset + 8 < bytesRead) {
        if (buf[offset] !== 0xff) {
          offset++
          continue
        }
        const marker = buf[offset + 1]
        if (
          marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3 ||
          marker === 0xc5 || marker === 0xc6 || marker === 0xc7 ||
          marker === 0xc9 || marker === 0xca || marker === 0xcb ||
          marker === 0xcd || marker === 0xce || marker === 0xcf
        ) {
          result = { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5), opaque: true }
          break
        }
        const segLen = buf.readUInt16BE(offset + 2)
        if (segLen < 2) break
        offset += 2 + segLen
      }
    } else if (bytesRead >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buf.toString('ascii', 12, 16)
      if (chunk === 'VP8X') {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
        const hasAlpha = (buf[20] & 0x10) !== 0
        result = { width: w, height: h, opaque: !hasAlpha }
      } else if (chunk === 'VP8 ' && bytesRead >= 30) {
        result = { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, opaque: true }
      } else if (chunk === 'VP8L' && bytesRead >= 25) {
        const bits = buf.readUInt32LE(21)
        const alphaIsUsed = ((bits >>> 28) & 1) !== 0
        result = { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, opaque: !alphaIsUsed }
      }
    }
  } catch {
    result = null
  }
  imageMetaCache.set(filePath, result)
  return result
}

export default defineConfig({
  base: "/MIMITools/",
  title: "MMT-Documents",
  description: "Documents for MMT",
  appearance: true,

  themeConfig: {
    nav,
    sidebar,
    search: {
      provider: 'local'
    }
  },

  markdown: {
    config: (md) => {
      md.use(tabsMarkdownPlugin)
      md.use(katexPlugin, {
        throwOnError: false,
        strict: false
      })

      // 自动为文档图片注入异步解码、固有宽高及纯不透明标记，避免滚动期重排、阻塞解码与离屏滤镜开销
      const defaultImageRule = md.renderer.rules.image
      md.renderer.rules.image = (tokens, idx, options, env, self) => {
        const token = tokens[idx]
        if (!token.attrGet('decoding')) {
          token.attrSet('decoding', 'async')
        }
        const envObj = (env ?? {}) as Record<string, unknown>
        const imgIndex = typeof envObj.__mmtImgCount === 'number' ? envObj.__mmtImgCount : 0
        envObj.__mmtImgCount = imgIndex + 1

        if (imgIndex === 0 && !token.attrGet('fetchpriority')) {
          token.attrSet('fetchpriority', 'high')
        }

        const src = token.attrGet('src')
        if (src && !/^https?:|^data:|^\/\//i.test(src)) {
          let resolved: string | null = null
          const cleanSrc = decodeURIComponent(src.split(/[?#]/)[0])
          if (cleanSrc.startsWith('/')) {
            resolved = path.join(DOCS_ROOT, 'public', cleanSrc)
          } else if (typeof envObj.path === 'string') {
            resolved = path.resolve(path.dirname(envObj.path), cleanSrc)
          }
          if (resolved && fs.existsSync(resolved)) {
            const meta = readImageMeta(resolved)
            if (meta && meta.width > 0 && meta.height > 0) {
              if (!token.attrGet('width') && !token.attrGet('height')) {
                token.attrSet('width', String(meta.width))
                token.attrSet('height', String(meta.height))
              }
              if (meta.opaque) {
                token.attrSet('data-opaque', '1')
              }
            }
          }
        }

        return defaultImageRule
          ? defaultImageRule(tokens, idx, options, env, self)
          : self.renderToken(tokens, idx, options)
      }
    },
    lineNumbers: true,
    math: true
  },
  vite: {
    optimizeDeps: {
      include: ['katex'],
      exclude: ['markdown-it-katex']
    },
    ssr: {
      noExternal: ['katex']
    }
  }
})
