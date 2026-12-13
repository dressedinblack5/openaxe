import {
  FrameBufferRenderable,
  RGBA,
  type ColorInput,
  type OptimizedBuffer,
  type RenderContext,
  type RenderableOptions,
} from "@opentui/core"
import { extend } from "@opentui/solid"

export type SpinnerColorGenerator = (
  frameIndex: number,
  charIndex: number,
  totalFrames: number,
  totalChars: number,
) => ColorInput

type SpinnerOptions = RenderableOptions<FrameBufferRenderable> & {
  frames?: string[]
  interval?: number
  color?: ColorInput | SpinnerColorGenerator
  backgroundColor?: ColorInput
}

const TRANSPARENT = RGBA.fromValues(0, 0, 0, 0)

function toRGBA(color: ColorInput | undefined): RGBA {
  if (color instanceof RGBA) return color
  if (typeof color === "string") return RGBA.fromHex(color)
  return TRANSPARENT
}

function frameWidth(frame: string): number {
  // shortcut: grapheme-cluster count via Intl handles braille/diamonds fine; wide CJK counts 1 (same limit as the old lib's fallback)
  return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(frame)].length
}

export class SpinnerRenderable extends FrameBufferRenderable {
  private spinnerFrames: string[] = ["•"]
  private spinnerInterval = 80
  private spinnerColor: ColorInput | SpinnerColorGenerator = TRANSPARENT
  private spinnerBackground: RGBA = TRANSPARENT
  private frameIndex = 0
  private elapsed = 0

  constructor(ctx: RenderContext, options: SpinnerOptions = {}) {
    super(ctx, {
      ...options,
      width: 1,
      height: 1,
      live: options.live ?? true,
      respectAlpha: false,
    })
    if (options.frames) this.frames = options.frames
    if (options.interval !== undefined) this.interval = options.interval
    if (options.color !== undefined) this.color = options.color
    if (options.backgroundColor !== undefined) this.backgroundColor = options.backgroundColor
  }

  set frames(value: string[]) {
    this.spinnerFrames = value.length > 0 ? value : ["•"]
    this.width = Math.max(1, ...this.spinnerFrames.map(frameWidth))
    this.frameIndex = 0
    this.requestRender()
  }

  set interval(value: number) {
    this.spinnerInterval = Math.min(1000, Math.max(1000 / 60, value))
  }

  set color(value: ColorInput | SpinnerColorGenerator) {
    this.spinnerColor = value
    this.requestRender()
  }

  set backgroundColor(value: ColorInput) {
    this.spinnerBackground = toRGBA(value)
    this.requestRender()
  }

  protected override renderSelf(buffer: OptimizedBuffer, deltaTime = 0): void {
    if (!this.visible || this.isDestroyed) return

    this.elapsed += deltaTime
    while (this.elapsed >= this.spinnerInterval) {
      this.elapsed -= this.spinnerInterval
      this.frameIndex = (this.frameIndex + 1) % this.spinnerFrames.length
    }

    const frame = this.spinnerFrames[this.frameIndex]
    const fb = this.frameBuffer
    fb.clear(this.spinnerBackground)

    if (typeof this.spinnerColor === "function") {
      const generate = this.spinnerColor
      const glyphs = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(frame)]
      glyphs.forEach((glyph, charIndex) => {
        const fg = toRGBA(generate(this.frameIndex, charIndex, this.spinnerFrames.length, glyphs.length))
        fb.drawChar(glyph.segment.codePointAt(0) ?? 0, charIndex, 0, fg, this.spinnerBackground)
      })
    } else {
      fb.drawText(frame, 0, 0, toRGBA(this.spinnerColor), this.spinnerBackground)
    }

    super.renderSelf(buffer)
  }
}

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    spinner: typeof SpinnerRenderable
  }
}

extend({ spinner: SpinnerRenderable })
