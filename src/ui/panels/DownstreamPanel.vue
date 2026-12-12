<script lang="ts">
/** As in the routing panel: the canvas the scene currently draws the profile on. */
let attached: HTMLCanvasElement | null = null
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SceneUi } from '../SceneUi'
import { DASH, fixed, whole } from '../format'
import UiIcon from '../controls/UiIcon.vue'
import UiPanel from '../controls/UiPanel.vue'
import UiSegmented from '../controls/UiSegmented.vue'
import UiSlider from '../controls/UiSlider.vue'
import UiStat from '../controls/UiStat.vue'
import UiSwitch from '../controls/UiSwitch.vue'

const props = defineProps<{ ui: SceneUi }>()
defineEmits<{ close: [] }>()

const down = computed(() => props.ui.state.downstream)
const status = computed(() => props.ui.state.downstream.status)
const actions = props.ui.actions

const SOURCES: Array<{ id: 'linked' | 'manual'; label: string }> = [
  { id: 'linked', label: '联动泄洪' },
  { id: 'manual', label: '指定流量' }
]

/** The figures mean something only while the flood is drawn. */
const live = computed(() => down.value.shown && !status.value.building)

/** What the river carries: worked out by the scene while shown, else what it would be given. */
const discharge = computed(() => {
  if (live.value) return status.value.discharge
  return down.value.source === 'manual' ? down.value.manualQ : props.ui.state.spillway.discharge + down.value.baseFlow
})

const riseAt = computed(() => (live.value && status.value.maxRise > 0 ? `距坝 ${fixed(status.value.maxRiseAt / 1000, 1)} km` : undefined))

const canvas = ref<HTMLCanvasElement | null>(null)

onMounted(() => {
  attached = canvas.value
  actions.attachDownstreamChart(canvas.value)
})

onBeforeUnmount(() => {
  if (attached !== canvas.value) return
  attached = null
  actions.attachDownstreamChart(null)
})
</script>

<template>
  <UiPanel title="下游淹没" icon="downstream" @close="$emit('close')">
    <template #head>
      <span v-if="status.building" class="ui-tag ui-tag--amber">推算中</span>
      <span v-else-if="down.shown" class="ui-tag ui-tag--live">显示中</span>
    </template>

    <div class="ui-section">
      <UiSwitch
        :model-value="down.shown || status.building"
        :disabled="status.building"
        hint="沿下游河道逐断面推算洪水位"
        data-action="downstream-shown"
        @update:model-value="(value) => actions.setDownstreamShown(value)"
      >
        显示淹没范围
      </UiSwitch>
      <div v-if="status.building" class="ui-note ui-down__building" role="status">
        <i class="ui-spinner" />
        <span>正在推算断面…</span>
      </div>
    </div>

    <div class="ui-section">
      <div class="ui-row">
        <span class="ui-row__label">流量来源</span>
        <UiSegmented label="流量来源" :model-value="down.source" :options="SOURCES" @update:model-value="(value) => actions.setDownstreamSource(value)" />
      </div>
      <div v-if="down.source === 'manual'" class="ui-field">
        <div class="ui-field__head">
          <span>指定流量</span>
          <span class="ui-field__value">{{ whole(down.manualQ) }} <small>m³/s</small></span>
        </div>
        <UiSlider
          :model-value="down.manualQ"
          :min="0"
          :max="5000"
          :step="50"
          label="指定流量"
          :value-text="`${whole(down.manualQ)} 立方米每秒`"
          @update:model-value="(value) => actions.setDownstreamManualQ(value)"
        />
      </div>
      <p v-else class="ui-down__hint">
        取泄洪闸门当前泄量，加河道基流 {{ whole(down.baseFlow) }} m³/s。
      </p>
    </div>

    <div class="ui-section">
      <div class="ui-down__figures" :class="{ 'ui-down__figures--idle': !live }">
        <div class="ui-stats">
          <UiStat label="下游流量" :value="whole(discharge)" unit="m³/s" :tone="live ? 'accent' : undefined" />
          <UiStat label="新增淹没面积" :value="live ? fixed(status.floodedArea, status.floodedArea < 1 ? 3 : 2) : DASH" unit="km²" />
          <UiStat label="滩地最大水深" :value="live ? fixed(status.floodedDepth, 2) : DASH" unit="m" />
          <UiStat label="最大涨幅" :value="live ? fixed(status.maxRise, 2) : DASH" unit="m" :hint="riseAt" />
        </div>

        <div class="ui-field">
          <div class="ui-field__head">
            <span>沿程水位涨幅</span>
            <span>坝址 → 下游 {{ fixed(status.length / 1000, 1) }} km</span>
          </div>
          <div class="ui-chart ui-down__chart">
            <canvas ref="canvas" class="ui-down__canvas" role="img" aria-label="沿程水位涨幅" />
            <span v-if="!live" class="ui-down__empty">显示淹没范围后绘出</span>
          </div>
        </div>
      </div>
    </div>

    <div class="ui-section">
      <UiSwitch :model-value="down.depth" hint="按水深给新淹没的滩地着色" data-action="downstream-depth" @update:model-value="(value) => actions.setDownstreamDepth(value)">
        按淹没水深着色
      </UiSwitch>
      <button type="button" class="ui-btn" @click="actions.flyToView('downstream')">
        <UiIcon name="eye" :size="16" />查看下游
      </button>
    </div>
  </UiPanel>
</template>

<style>
.ui-down__hint {
  margin: 0;
  font-size: 12px;
  color: var(--ui-text-3);
}

.ui-down__building {
  align-items: center;
}

.ui-spinner {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.2);
  border-top-color: var(--ui-accent);
  animation: ui-spin 0.8s linear infinite;
}

@keyframes ui-spin {
  to {
    transform: rotate(360deg);
  }
}

.ui-down__figures {
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: opacity 180ms var(--ui-ease);
}

.ui-down__figures--idle {
  opacity: 0.5;
}

.ui-down__figures .ui-field {
  gap: 6px;
}

.ui-down__chart {
  position: relative;
}

.ui-down__canvas {
  height: 96px;
}

.ui-down__figures--idle .ui-down__canvas {
  visibility: hidden;
}

.ui-down__empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  color: var(--ui-text-2);
}
</style>
