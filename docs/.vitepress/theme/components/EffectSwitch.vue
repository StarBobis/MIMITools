<script setup>
import { ref, watch, nextTick, onBeforeUnmount, onMounted } from 'vue'
import { useRoute, withBase } from 'vitepress'
import { initMeteorEffect, stopMeteorEffect } from '../meteors'
import { isEffectsEnabled } from '../themeState'
// @ts-ignore
import customStyles from '../index.css?inline'

const FONTS_LINK_ID = 'mmt-effect-fonts'
const FONTS_HREF = 'https://fonts.googleapis.com/css2?family=Fira+Code:wght@400;500&family=Rajdhani:wght@600;700&display=swap'
const STYLE_TAG_ID = 'custom-theme-styles'
const DARK_PULSE_CLASS = 'mmt-dark-pulse'
const ANIM_PAUSED_CLASS = 'mmt-anim-paused'
const PAGE_HIDDEN_CLASS = 'mmt-page-hidden'
const NO_TRANSITION_CLASS = 'mmt-no-transition'
const ANIM_OBSERVE_SELECTOR = '.vp-doc h1, .vp-doc ul, .VPHero'

const route = useRoute()
const isLoading = ref(false)
const videoElement = ref(null)

let cachedStyleEl = null
let videoPlaybackStarted = false
let animObserver = null
let imgPredecodeObserver = null
let predecodeToken = 0
let lastScrollTime = 0
let scrollListenerBound = false
let observedElements = new Set()
let routeScanRafId = null
let visibilityListenerBound = false

const ensureEffectFonts = () => {
  if (document.getElementById(FONTS_LINK_ID)) return
  const link = document.createElement('link')
  link.id = FONTS_LINK_ID
  link.rel = 'stylesheet'
  link.href = FONTS_HREF
  // 非阻塞加载，避免外部字体超时阻塞首屏样式应用
  link.media = 'print'
  link.onload = () => {
    link.media = 'all'
  }
  document.head.appendChild(link)
}

const ensureDarkPulseLayer = () => {
  if (document.querySelector(`.${DARK_PULSE_CLASS}`)) return
  const el = document.createElement('div')
  el.className = DARK_PULSE_CLASS
  el.setAttribute('aria-hidden', 'true')
  document.body.appendChild(el)
}

const removeDarkPulseLayer = () => {
  const el = document.querySelector(`.${DARK_PULSE_CLASS}`)
  if (el) el.remove()
}

const clearAnimObserver = () => {
  predecodeToken++
  if (routeScanRafId !== null) {
    cancelAnimationFrame(routeScanRafId)
    routeScanRafId = null
  }
  if (animObserver) {
    animObserver.disconnect()
    animObserver = null
  }
  if (imgPredecodeObserver) {
    imgPredecodeObserver.disconnect()
    imgPredecodeObserver = null
  }
  observedElements.forEach((el) => {
    el.classList.remove(ANIM_PAUSED_CLASS)
  })
  observedElements.clear()
}

const onPassiveScroll = () => {
  lastScrollTime = performance.now()
}

const bindScrollTracker = () => {
  if (scrollListenerBound) return
  window.addEventListener('scroll', onPassiveScroll, { passive: true })
  scrollListenerBound = true
}

const unbindScrollTracker = () => {
  if (!scrollListenerBound) return
  window.removeEventListener('scroll', onPassiveScroll)
  scrollListenerBound = false
}

const predecodeDocImages = () => {
  if (typeof IntersectionObserver === 'undefined') return
  const imgs = document.querySelectorAll('.vp-doc img')
  if (!imgs.length) return

  bindScrollTracker()

  // 仅在非滚动空闲阶段预解码临近图片，避免与滚动期视口光栅解码竞争线程
  const token = predecodeToken
  const decoded = new WeakSet()
  const queue = []
  let pumping = false

  const scheduleNext = (fn, delay = 32) => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback((deadline) => {
        if (token !== predecodeToken) {
          pumping = false
          return
        }
        if (performance.now() - lastScrollTime < 180 || (deadline.timeRemaining() < 6 && !deadline.didTimeout)) {
          setTimeout(() => scheduleNext(fn, 80), 80)
          return
        }
        fn()
      }, { timeout: 500 })
    } else {
      setTimeout(() => {
        if (token !== predecodeToken) {
          pumping = false
          return
        }
        if (performance.now() - lastScrollTime < 180) {
          scheduleNext(fn, 80)
          return
        }
        fn()
      }, delay)
    }
  }

  const pump = () => {
    if (pumping || !queue.length || token !== predecodeToken) return
    pumping = true
    const runNext = () => {
      if (token !== predecodeToken) {
        pumping = false
        return
      }
      const img = queue.shift()
      if (!img) {
        pumping = false
        return
      }
      if (typeof img.decode === 'function') {
        img.decode().catch(() => {}).finally(() => {
          scheduleNext(runNext, 32)
        })
      } else {
        scheduleNext(runNext, 0)
      }
    }
    scheduleNext(runNext, 32)
  }

  imgPredecodeObserver = new IntersectionObserver(
    (entries) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        if (!entry.isIntersecting) continue
        const img = entry.target
        if (decoded.has(img)) continue
        decoded.add(img)
        imgPredecodeObserver?.unobserve(img)
        queue.push(img)
      }
      pump()
    },
    { rootMargin: '1200px 0px' }
  )

  for (let i = 0; i < imgs.length; i++) {
    imgPredecodeObserver.observe(imgs[i])
  }
}

const observeOffscreenAnimations = () => {
  if (typeof IntersectionObserver === 'undefined') return
  clearAnimObserver()

  animObserver = new IntersectionObserver(
    (entries) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]
        entry.target.classList.toggle(ANIM_PAUSED_CLASS, !entry.isIntersecting)
      }
    },
    { rootMargin: '200px 0px' }
  )

  const targets = document.querySelectorAll(ANIM_OBSERVE_SELECTOR)
  for (let i = 0; i < targets.length; i++) {
    const el = targets[i]
    observedElements.add(el)
    animObserver.observe(el)
  }

  predecodeDocImages()
}

const scheduleObserveScan = () => {
  if (!isEffectsEnabled.value) return
  if (routeScanRafId !== null) cancelAnimationFrame(routeScanRafId)
  routeScanRafId = requestAnimationFrame(() => {
    routeScanRafId = null
    if (isEffectsEnabled.value) {
      observeOffscreenAnimations()
    }
  })
}

const handleVisibilityChange = () => {
  const hidden = document.hidden
  document.documentElement.classList.toggle(PAGE_HIDDEN_CLASS, hidden)
  const video = videoElement.value
  if (!video) return
  if (hidden) {
    video.pause()
  } else if (isEffectsEnabled.value && videoPlaybackStarted) {
    video.play().catch(() => {})
  }
}

const bindVisibilityListener = () => {
  if (visibilityListenerBound) return
  document.addEventListener('visibilitychange', handleVisibilityChange)
  visibilityListenerBound = true
  handleVisibilityChange()
}

const unbindVisibilityListener = () => {
  if (!visibilityListenerBound) return
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  visibilityListenerBound = false
  document.documentElement.classList.remove(PAGE_HIDDEN_CLASS)
}

const toggleEffects = () => {
  if (isEffectsEnabled.value) {
    // Turn off
    isEffectsEnabled.value = false
    disableEffects()
    localStorage.setItem('visual-effects-enabled', 'false')
  } else {
    // Turn on
    isEffectsEnabled.value = true
    isLoading.value = true
    enableEffects()
    localStorage.setItem('visual-effects-enabled', 'true')
  }
}

const disableEffects = () => {
  videoPlaybackStarted = false
  clearAnimObserver()
  unbindScrollTracker()
  unbindVisibilityListener()
  document.documentElement.classList.remove(NO_TRANSITION_CLASS)

  // Remove video
  if (videoElement.value) {
    videoElement.value.pause()
    videoElement.value.removeAttribute('src')
    videoElement.value.load()
    videoElement.value.remove()
    videoElement.value = null
  } else {
    const el = document.querySelector('.bg-video')
    if (el) {
      // @ts-ignore
      el.pause()
      // @ts-ignore
      el.removeAttribute('src')
      // @ts-ignore
      el.load()
      el.remove()
    }
  }

  // Stop meteors
  stopMeteorEffect()

  // Remove dark pulse compositor layer
  removeDarkPulseLayer()

  // Remove custom CSS (keep element cached for instant re-enable)
  const styleTag = document.getElementById(STYLE_TAG_ID)
  if (styleTag) {
    styleTag.remove()
  }
}

const enableEffects = () => {
  // Inject custom CSS (reuse cached style node to avoid re-parsing)
  if (!document.getElementById(STYLE_TAG_ID)) {
    // 注入瞬间抑制 50+ 个元素的默认->特效样式过渡抖动，首帧后立即恢复所有交互过渡
    document.documentElement.classList.add(NO_TRANSITION_CLASS)
    if (!cachedStyleEl) {
      const style = document.createElement('style')
      style.id = STYLE_TAG_ID
      style.textContent = customStyles
      cachedStyleEl = style
    }
    document.head.appendChild(cachedStyleEl)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.documentElement.classList.remove(NO_TRANSITION_CLASS)
      })
    })
  }

  ensureEffectFonts()
  ensureDarkPulseLayer()
  bindVisibilityListener()

  // Start meteors immediately
  initMeteorEffect()

  // Load video
  loadVideo()

  // Pause off-screen infinite CSS animations automatically
  scheduleObserveScan()
}

const loadVideo = () => {
  const videoUrl = withBase('/background.webm')
  createVideoElement(videoUrl)
}

const createVideoElement = (src) => {
  // Avoid duplicates
  if (document.querySelector('.bg-video')) return

  const video = document.createElement('video')
  video.className = 'bg-video'
  video.muted = true
  video.loop = true
  video.preload = 'auto'
  video.playsInline = true
  video.disablePictureInPicture = true

  video.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: -1;
    opacity: 0;
    pointer-events: none;
    will-change: transform;
    transform: translateZ(0);
    contain: strict;
    transition: opacity 1.5s ease-in-out;
  `

  document.body.appendChild(video)
  videoElement.value = video

  const showPausedFrame = () => {
    // Show the video element at its current position (paused) as a static background
    video.style.opacity = '0.3'
    isLoading.value = false
  }

  const startPlayback = () => {
    videoPlaybackStarted = true
    video.currentTime = 0
    if (!document.hidden) {
      video.play().catch(() => {})
    }
  }

  video.addEventListener('loadeddata', () => {
    // Seek to 1s to show a representative paused frame
    video.currentTime = 1
    showPausedFrame()
    // If fully buffered already, start playing immediately
    if (video.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA) {
      startPlayback()
    }
  }, { once: true })

  // Fires when the browser has buffered enough data to play through the entire video
  video.addEventListener('canplaythrough', startPlayback, { once: true })

  video.addEventListener('error', () => {
    if (src.endsWith('.webm')) {
      video.pause()
      video.removeAttribute('src')
      video.load()
      video.remove()
      if (videoElement.value === video) {
        videoElement.value = null
      }
      createVideoElement(withBase('/background.mp4'))
    } else {
      isLoading.value = false
    }
  }, { once: true })

  video.src = src
  video.load()

  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    video.currentTime = 1
    showPausedFrame()
  }
  if (video.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA) {
    startPlayback()
  }
}

watch(
  () => route.path,
  async () => {
    if (!isEffectsEnabled.value) return
    await nextTick()
    scheduleObserveScan()
  }
)

onMounted(() => {
  // Always enable effects
  isEffectsEnabled.value = true
  isLoading.value = true
  enableEffects()
})

onBeforeUnmount(() => {
  disableEffects()
})
</script>

<template>
  <div class="effect-control" :class="{ active: isEffectsEnabled, loading: isLoading }">
    <button
      class="effect-switch"
      @click="toggleEffects"
      :title="isEffectsEnabled ? '关闭视觉特效 (节省性能)' : '开启视觉特效 (消耗性能)'"
      :disabled="isLoading"
      :aria-pressed="isEffectsEnabled"
    >
      <span class="effect-track" aria-hidden="true">
        <span class="effect-thumb"></span>
      </span>
      <span class="effect-label">FX</span>
      <span class="effect-status">{{ isLoading ? '...' : isEffectsEnabled ? 'ON' : 'OFF' }}</span>
    </button>
  </div>
</template>

<style scoped>
.effect-control {
  display: flex;
  align-items: center;
  margin-left: 8px;
  height: 28px;
}

.effect-switch {
  -webkit-appearance: none;
  appearance: none;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 3px 8px 3px 4px;
  border: 1px solid rgba(1, 139, 141, 0.18);
  border-radius: 999px !important;
  background: rgba(255, 255, 255, 0.68);
  background-clip: padding-box;
  color: var(--vp-c-text-1);
  cursor: pointer;
  overflow: hidden;
  transition: border-color 0.2s ease, background-color 0.2s ease, transform 0.2s ease;
}

.dark .effect-switch {
  border-color: rgba(113, 226, 209, 0.2);
  background: rgba(13, 58, 105, 0.18);
}

.effect-switch:hover:not(:disabled),
.effect-switch:focus-visible {
  border-color: rgba(1, 139, 141, 0.38);
  background: rgba(113, 226, 209, 0.12);
}

.dark .effect-switch:hover:not(:disabled),
.dark .effect-switch:focus-visible {
  border-color: rgba(113, 226, 209, 0.38);
  background: rgba(113, 226, 209, 0.1);
}

.effect-switch:hover:not(:disabled) {
  transform: translateY(-1px);
}

.effect-switch:focus-visible {
  outline: 2px solid rgba(113, 226, 209, 0.55);
  outline-offset: 2px;
}

.effect-switch:disabled {
  cursor: wait;
  opacity: 0.72;
}

.effect-track {
  position: relative;
  flex: 0 0 auto;
  width: 26px;
  height: 16px;
  border-radius: 999px !important;
  background: rgba(200, 22, 29, 0.12);
  transition: background-color 0.2s ease;
}

.effect-control.active .effect-track {
  background: rgba(110, 204, 84, 0.18);
}

.effect-thumb {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 10px;
  height: 10px;
  border-radius: 50% !important;
  background: var(--MMT-danger);
  transition: transform 0.2s ease, background-color 0.2s ease;
}

.effect-control.active .effect-thumb {
  transform: translateX(10px);
  background: var(--MMT-success);
}

.effect-control.loading .effect-thumb {
  background: var(--MMT-tech);
}

.effect-label {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0;
  line-height: 1;
}

.effect-status {
  min-width: 18px;
  color: var(--MMT-danger);
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0;
  line-height: 1;
  text-align: right;
}

.effect-control.active .effect-status {
  color: var(--MMT-success);
}

.effect-control:not(.active) .effect-status {
  color: var(--MMT-danger);
}

.effect-control.loading .effect-status {
  color: var(--MMT-info);
}

@media (max-width: 768px) {
  .effect-control {
    display: none;
  }
}
</style>
