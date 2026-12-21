<script setup lang="ts">
/**
 * A band of the day's sunlight colours, scrubbed to choose the clock time.
 * Click or drag anywhere on the band; arrow keys step, Shift or Page keys move
 * by an hour, Home/End go to the ends. The marker and its readout follow the
 * value, which the scene owns.
 */
import { computed, ref } from 'vue'

const props = withDefaults(
  defineProps<{
    modelValue: number
    min: number
    max: number
    step?: number
    disabled?: boolean
    /** CSS gradient across the band, e.g. from `timeBandGradient`. */
    gradient: string
    /** What the control sets, for screen readers. */
    label?: string
    /** The value as text, for screen readers ("13:00 午后"). */
    valueText?: string
    /** Tick labels under the band: [{ hour, label }]. */
    ticks?: ReadonlyArray<{ hour: number; label: string }>
  }>(),
  {
    step: 0.1,
    disabled: false,
    ticks: () => [
      { hour: 0, label: '00:00' },
      { hour: 6, label: '06:00' },
      { hour: 12, label: '12:00' },
      { hour: 18, label: '18:00' },
      { hour: 24, label: '24:00' }
    ]
  }
)
const emit = defineEmits<{ 'update:modelValue': [value: number] }>()

const track = ref<HTMLElement | null>(null)
let activePointer: number | null = null

const share = computed(() => {
  const span = props.max - props.min
  if (!(span > 0)) return 0
  return Math.min(Math.max((props.modelValue - props.min) / span, 0), 1)
})

/** Where the readout sits above the band; kept in from the ends so it is never clipped. */
const flagShare = computed(() => Math.min(Math.max(share.value, 0.11), 0.89))

const tickItems = computed(() =>
  props.ticks
    .filter((tick) => tick.hour >= props.min && tick.hour <= props.max)
    .map((tick) => ({
      label: tick.label,
      share: props.max > props.min ? (tick.hour - props.min) / (props.max - props.min) : 0
    }))
)

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function snap(value: number): number {
  const step = props.step > 0 ? props.step : 0.1
  const snapped = props.min + Math.round((value - props.min) / step) * step
  return Number(clamp(snapped, props.min, props.max).toFixed(3))
}

function valueFromClientX(clientX: number): number | null {
  const element = track.value
  if (!element) return null
  const rect = element.getBoundingClientRect()
  if (!(rect.width > 0)) return null
  const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
  return snap(props.min + ratio * (props.max - props.min))
}

function setValue(value: number) {
  if (props.disabled) return
  const next = snap(value)
  if (next !== props.modelValue) emit('update:modelValue', next)
}

function onPointerDown(event: PointerEvent) {
  if (props.disabled || event.button !== 0) return
  const next = valueFromClientX(event.clientX)
  if (next === null) return
  event.preventDefault()
  activePointer = event.pointerId
  track.value?.setPointerCapture?.(event.pointerId)
  track.value?.focus({ preventScroll: true })
  setValue(next)
}

function onPointerMove(event: PointerEvent) {
  if (activePointer !== event.pointerId) return
  const next = valueFromClientX(event.clientX)
  if (next !== null) setValue(next)
}

function onPointerUp(event: PointerEvent) {
  if (activePointer !== event.pointerId) return
  activePointer = null
  if (track.value?.hasPointerCapture?.(event.pointerId)) {
    track.value.releasePointerCapture(event.pointerId)
  }
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled) return
  const step = props.step > 0 ? props.step : 0.1
  let next: number | null = null
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowDown':
      next = props.modelValue - (event.shiftKey ? 1 : step)
      break
    case 'ArrowRight':
    case 'ArrowUp':
      next = props.modelValue + (event.shiftKey ? 1 : step)
      break
    case 'PageDown':
      next = props.modelValue - 1
      break
    case 'PageUp':
      next = props.modelValue + 1
      break
    case 'Home':
      next = props.min
      break
    case 'End':
      next = props.max
      break
    default:
      return
  }
  event.preventDefault()
  setValue(next)
}
</script>

<template>
  <div class="ui-timeband" :class="{ 'ui-timeband--disabled': disabled }">
    <div
      ref="track"
      class="ui-timeband__bar"
      role="slider"
      :tabindex="disabled ? -1 : 0"
      :aria-label="label"
      :aria-valuemin="min"
      :aria-valuemax="max"
      :aria-valuenow="modelValue"
      :aria-valuetext="valueText"
      :aria-disabled="disabled || undefined"
      aria-orientation="horizontal"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @keydown="onKeydown"
    >
      <span class="ui-timeband__ramp" :style="{ background: gradient }" />
      <span class="ui-timeband__marker" :style="{ left: `${share * 100}%` }">
        <span class="ui-timeband__knob" />
      </span>
      <span v-if="valueText" class="ui-timeband__flag" :style="{ left: `${flagShare * 100}%` }">
        {{ valueText }}
      </span>
    </div>
    <div class="ui-timeband__ticks" aria-hidden="true">
      <span
        v-for="tick in tickItems"
        :key="tick.label"
        class="ui-timeband__tick"
        :style="{ left: `${tick.share * 100}%` }"
      >
        {{ tick.label }}
      </span>
    </div>
  </div>
</template>

<style>
.ui-timeband {
  position: relative;
  padding-top: 28px;
  touch-action: none;
}

.ui-timeband__bar {
  position: relative;
  height: 24px;
  border-radius: 9px;
  cursor: pointer;
  touch-action: none;
}

.ui-timeband__bar:focus-visible {
  outline: 2px solid var(--ui-accent);
  outline-offset: 3px;
}

.ui-timeband__ramp {
  position: absolute;
  inset: 0;
  display: block;
  border-radius: 9px;
  box-shadow:
    inset 0 0 0 1px rgba(255, 255, 255, 0.16),
    0 1px 3px rgba(0, 0, 0, 0.35);
  overflow: hidden;
}

.ui-timeband__ramp::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    to bottom,
    rgba(255, 255, 255, 0.22),
    rgba(255, 255, 255, 0) 46%,
    rgba(0, 0, 0, 0.2)
  );
}

.ui-timeband__marker {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 2px;
  transform: translateX(-50%);
  border-radius: 1px;
  background: #fff;
  box-shadow:
    0 0 0 1px rgba(8, 12, 18, 0.55),
    0 0 10px rgba(255, 255, 255, 0.45);
  pointer-events: none;
}

.ui-timeband__knob {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 14px;
  height: 14px;
  transform: translate(-50%, -50%);
  border-radius: 50%;
  background: #fff;
  box-shadow:
    0 0 0 2px rgba(8, 12, 18, 0.65),
    0 1px 4px rgba(0, 0, 0, 0.5);
  transition: transform 150ms var(--ui-ease);
}

.ui-timeband__bar:hover .ui-timeband__knob {
  transform: translate(-50%, -50%) scale(1.08);
}

.ui-timeband__flag {
  position: absolute;
  top: -25px;
  transform: translateX(-50%);
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(10, 15, 23, 0.86);
  box-shadow:
    inset 0 0 0 1px var(--ui-line),
    0 1px 4px rgba(0, 0, 0, 0.35);
  color: var(--ui-text);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: 0.02em;
  white-space: nowrap;
  pointer-events: none;
}

.ui-timeband__ticks {
  position: relative;
  height: 16px;
  margin-top: 5px;
  font-size: 10.5px;
  color: var(--ui-text-3);
}

.ui-timeband__tick {
  position: absolute;
  top: 0;
  transform: translateX(-50%);
  white-space: nowrap;
}

.ui-timeband__tick:first-child {
  transform: translateX(0);
}

.ui-timeband__tick:last-child {
  transform: translateX(-100%);
}

.ui-timeband--disabled {
  opacity: 0.45;
}

.ui-timeband--disabled .ui-timeband__bar {
  cursor: not-allowed;
}
</style>
