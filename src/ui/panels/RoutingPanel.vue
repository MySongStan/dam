<script lang="ts">
/**
 * The canvas the scene currently draws the hydrograph on. A panel that goes
 * away lets go of the chart only if its own canvas is still the one in use
 * (the panel may have been reopened while the old one was fading out).
 */
let attached: HTMLCanvasElement | null = null
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SceneUi } from '../SceneUi'
import { DASH, fixed, whole } from '../format'
import UiIcon from '../controls/UiIcon.vue'
import UiPanel from '../controls/UiPanel.vue'
import UiSegmented from '../controls/UiSegmented.vue'
import UiStat from '../controls/UiStat.vue'

const props = defineProps<{ ui: SceneUi }>()
defineEmits<{ close: [] }>()

const routing = computed(() => props.ui.state.routing)
const status = computed(() => props.ui.state.routing.status)
const actions = props.ui.actions

const START_OPTIONS: Array<{ id: 'floodLimit' | 'current'; label: string }> = [
  { id: 'floodLimit', label: '汛限水位' },
  { id: 'current', label: '当前水位' }
]

const speedOptions = computed(() => routing.value.speeds.map((speed) => ({ id: speed, label: `×${speed}` })))

/** Mid-run: the flood and the level it starts from are fixed. */
const locked = computed(() => status.value.active && !status.value.finished)

const phase = computed(() => {
  if (routing.value.running) return { text: '演算中', tone: 'live' }
  if (status.value.finished) return { text: '已完成', tone: '' }
  if (status.value.active) return { text: '已暂停', tone: 'amber' }
  return { text: '未开始', tone: '' }
})

const startLabel = computed(() => {
  if (status.value.finished) return '重新演算'
  if (status.value.active) return '继续'
  return '开始演算'
})

const progress = computed(() => {
  const duration = status.value.duration
  if (!status.value.active || !(duration > 0)) return 0
  return Math.min(Math.max(status.value.hour / duration, 0), 1)
})

const peakCut = computed(() => {
  const { peakInflow, peakOutflow } = status.value
  if (!(peakInflow > 0)) return DASH
  return fixed(((peakInflow - peakOutflow) / peakInflow) * 100, 1)
})

const overCheck = computed(() => status.value.active && status.value.maxLevel > status.value.checkLevel)
const overShown = computed(() => status.value.active && status.value.level > status.value.shownLimit)

const canvas = ref<HTMLCanvasElement | null>(null)

onMounted(() => {
  attached = canvas.value
  actions.attachRoutingChart(canvas.value)
})

onBeforeUnmount(() => {
  if (attached !== canvas.value) return
  attached = null
  actions.attachRoutingChart(null)
})
</script>

<template>
  <UiPanel title="调洪演算" icon="routing" @close="$emit('close')">
    <template #head>
      <span class="ui-tag" :class="phase.tone ? `ui-tag--${phase.tone}` : ''">{{ phase.text }}</span>
    </template>

    <div class="ui-section">
      <div class="ui-row">
        <span class="ui-row__label">来水</span>
        <label class="ui-select">
          <select
            aria-label="来水过程"
            :value="routing.presetId"
            :disabled="locked"
            @change="actions.setRoutingPreset(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="preset in routing.presets" :key="preset.id" :value="preset.id">
              {{ preset.name }} · 洪峰 {{ whole(preset.peak) }} m³/s
            </option>
          </select>
          <UiIcon name="chevron" :size="16" />
        </label>
      </div>
      <div class="ui-row">
        <span class="ui-row__label">调度</span>
        <UiSegmented label="调度方式" :model-value="routing.mode" :options="routing.modes" @update:model-value="(value) => actions.setRoutingMode(value)" />
      </div>
      <div class="ui-row">
        <span class="ui-row__label">起调水位</span>
        <UiSegmented
          label="起调水位"
          :model-value="routing.start"
          :options="START_OPTIONS"
          :disabled="locked"
          @update:model-value="(value) => actions.setRoutingStart(value)"
        />
      </div>
      <div class="ui-row">
        <span class="ui-row__label" title="每秒推进的洪水小时数">速度<small>h/s</small></span>
        <UiSegmented
          variant="chips"
          label="演算速度，每秒推进的洪水小时数"
          :model-value="routing.speed"
          :options="speedOptions"
          @update:model-value="(value) => actions.setRoutingSpeed(value)"
        />
      </div>
      <p v-if="locked" class="ui-routing__hint">演算进行中，来水与起调水位在重置后才能更改。</p>
    </div>

    <div class="ui-section">
      <div class="ui-btn-row">
        <button
          v-if="!routing.running"
          type="button"
          class="ui-btn ui-btn--primary ui-btn--block"
          data-action="routing-start"
          @click="actions.startRouting()"
        >
          <UiIcon name="play" :size="16" />{{ startLabel }}
        </button>
        <button
          v-else
          type="button"
          class="ui-btn ui-btn--outline ui-btn--block"
          data-action="routing-pause"
          @click="actions.pauseRouting()"
        >
          <UiIcon name="pause" :size="16" />暂停
        </button>
        <button type="button" class="ui-btn" :disabled="!status.active" data-action="routing-reset" @click="actions.resetRouting()">
          <UiIcon name="reset" :size="16" />重置
        </button>
      </div>

      <div class="ui-routing__progress">
        <div class="ui-routing__clock">
          <span>
            第 <b>{{ fixed(status.active ? status.hour : 0, 1) }}</b> / {{ whole(status.duration) }} 小时
          </span>
          <span>{{ whole(progress * 100) }}%</span>
        </div>
        <div class="ui-routing__track" role="progressbar" aria-label="演算进度" :aria-valuenow="Math.round(progress * 100)" aria-valuemin="0" aria-valuemax="100">
          <i :style="{ width: `${progress * 100}%` }" />
        </div>
      </div>

      <div class="ui-chart">
        <canvas ref="canvas" class="ui-routing__canvas" role="img" aria-label="入库、出库流量与库水位过程线" />
      </div>
      <div class="ui-chart-legend">
        <span><i :style="{ background: routing.chartColors.inflow }" />入库流量 m³/s</span>
        <span><i :style="{ background: routing.chartColors.outflow }" />出库流量 m³/s</span>
        <span><i :style="{ background: routing.chartColors.level }" />库水位 m</span>
      </div>
    </div>

    <div class="ui-section">
      <div v-if="overCheck" class="ui-note ui-note--red" role="alert">
        <UiIcon name="warn" :size="16" />
        <span>
          <strong>超校核洪水位</strong>
          最高水位 {{ fixed(status.maxLevel, 2) }} m，高出 {{ fixed(status.maxLevel - status.checkLevel, 2) }} m
        </span>
      </div>
      <div v-if="overShown" class="ui-note">
        <UiIcon name="info" :size="16" />
        <span>水位已超出场景可显示范围（最高 {{ fixed(status.shownLimit, 2) }} m）</span>
      </div>

      <h3 class="ui-section__title">当前 <em>第 {{ fixed(status.active ? status.hour : 0, 1) }} 小时</em></h3>
      <div class="ui-stats ui-stats--4">
        <UiStat compact label="库水位" :value="fixed(status.level, 2)" unit="m" />
        <UiStat compact label="闸门开度" :value="whole(status.opening * 100)" unit="%" />
        <UiStat compact label="入库" :value="whole(status.inflow)" unit="m³/s" />
        <UiStat compact label="出库" :value="whole(status.outflow)" unit="m³/s" />
      </div>
      <h3 class="ui-section__title">本场洪水</h3>
      <div class="ui-stats ui-stats--4">
        <UiStat compact label="入库洪峰" :value="status.active ? whole(status.peakInflow) : DASH" unit="m³/s" />
        <UiStat compact label="最大下泄" :value="status.active ? whole(status.peakOutflow) : DASH" unit="m³/s" />
        <UiStat
          compact
          label="最高水位"
          :value="status.active ? fixed(status.maxLevel, 2) : DASH"
          unit="m"
          :tone="overCheck ? 'red' : undefined"
          :hint="status.active ? `第 ${fixed(status.maxLevelHour, 1)} 小时` : undefined"
        />
        <UiStat compact label="削峰率" :value="status.active ? peakCut : DASH" unit="%" />
      </div>
    </div>
  </UiPanel>
</template>

<style>
.ui-row__label small {
  margin-left: 4px;
  font-size: 11px;
  color: var(--ui-text-3);
}

.ui-routing__hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--ui-text-3);
}

.ui-routing__progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ui-routing__clock {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 12px;
  color: var(--ui-text-2);
}

.ui-routing__clock b {
  font-size: 15px;
  font-weight: 600;
  color: var(--ui-text);
}

.ui-routing__track {
  height: 4px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.14);
  overflow: hidden;
}

.ui-routing__track i {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: var(--ui-accent);
}

.ui-routing__canvas {
  height: 150px;
}
</style>
