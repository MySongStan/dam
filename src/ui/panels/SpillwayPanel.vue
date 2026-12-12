<script setup lang="ts">
import { computed } from 'vue'
import type { SceneUi } from '../SceneUi'
import { fixed, whole } from '../format'
import UiPanel from '../controls/UiPanel.vue'
import UiSegmented from '../controls/UiSegmented.vue'
import UiSlider from '../controls/UiSlider.vue'
import UiStat from '../controls/UiStat.vue'

const props = defineProps<{ ui: SceneUi }>()
defineEmits<{ close: [] }>()

const gate = computed(() => props.ui.state.spillway)
const actions = props.ui.actions

const PRESETS = [0, 25, 50, 75, 100].map((pct) => ({ id: pct, label: `${pct}%` }))

const asked = computed(() => Math.min(Math.max(gate.value.openingPct, 0), 100))
const actual = computed(() => Math.min(Math.max(gate.value.gatePct, 0), 100))

const motion = computed(() => {
  const gap = asked.value - actual.value
  if (gap > 0.5) return { text: '开启中', live: true }
  if (gap < -0.5) return { text: '关闭中', live: true }
  if (actual.value <= 0) return { text: '已关闭', live: false }
  return { text: actual.value >= 99.5 ? '全开' : '已到位', live: false }
})

/** The leaf in the little elevation: it travels 38 units from shut to fully open. */
const TRAVEL = 38
const leafY = computed(() => 48 - (actual.value / 100) * TRAVEL)
const askedY = computed(() => 88 - (asked.value / 100) * TRAVEL)
</script>

<template>
  <UiPanel title="泄洪闸门" icon="gate" @close="$emit('close')">
    <div class="ui-section">
      <div class="ui-gate">
        <svg class="ui-gate__draw" viewBox="0 0 96 96" width="96" height="96" aria-hidden="true">
          <defs>
            <clipPath id="ui-gate-bay"><rect x="20" y="10" width="56" height="78" /></clipPath>
          </defs>
          <!-- the bay -->
          <rect x="20" y="10" width="56" height="78" class="ui-gate__bay" />
          <!-- water passing under the leaf -->
          <rect x="20" :y="leafY + 40" width="56" :height="Math.max(88 - (leafY + 40), 0)" class="ui-gate__flow" />
          <!-- the leaf -->
          <g clip-path="url(#ui-gate-bay)">
            <g :transform="`translate(0 ${leafY})`">
              <rect x="21.500" y="0.750" width="53" height="38.500" rx="1.500" class="ui-gate__leaf" />
              <path d="M21.500 13.500h53M21.500 26.500h53M48 0.750v38.500" class="ui-gate__rib" />
            </g>
          </g>
          <!-- where the leaf is asked to stand -->
          <path :d="`M14 ${askedY}h68`" class="ui-gate__asked" />
          <!-- piers, beam and sill -->
          <path d="M10 6h76v4H10zM10 10h10v78H10zM76 10h10v78H76z" class="ui-gate__pier" />
          <path d="M4 88.750h88" class="ui-gate__sill" />
        </svg>

        <div class="ui-gate__read">
          <div class="ui-gate__line">
            <span class="ui-gate__label">闸门实际开度</span>
            <span class="ui-tag" :class="{ 'ui-tag--live': motion.live }">{{ motion.text }}</span>
          </div>
          <div class="ui-gate__value">{{ whole(actual) }}<small>%</small></div>
          <div
            class="ui-gate__bar"
            role="img"
            :aria-label="`闸门实际开度 ${whole(actual)}%，设定开度 ${whole(asked)}%`"
          >
            <i class="ui-gate__fill" :style="{ width: `${actual}%` }" />
            <i class="ui-gate__tick" :style="{ left: `${asked}%` }" />
          </div>
          <div class="ui-gate__line ui-gate__line--foot">
            <span><i class="ui-gate__key ui-gate__key--fill" />实际</span>
            <span><i class="ui-gate__key ui-gate__key--tick" />设定 {{ whole(asked) }}%</span>
          </div>
        </div>
      </div>

      <button
        type="button"
        class="ui-btn ui-btn--large"
        :class="gate.open ? 'ui-btn--outline' : 'ui-btn--primary'"
        data-action="spillway-toggle"
        @click="actions.setSpillwayOpen(!gate.open)"
      >
        {{ gate.open ? '关闸' : '开闸泄洪' }}
      </button>
    </div>

    <div class="ui-section">
      <div class="ui-field">
        <div class="ui-field__head">
          <span>设定开度</span>
          <span class="ui-field__value">{{ whole(asked) }} <small>%</small></span>
        </div>
        <UiSlider
          :model-value="asked"
          :min="0"
          :max="100"
          :step="5"
          label="设定开度"
          :value-text="`${whole(asked)}%`"
          @update:model-value="(pct) => actions.setSpillwayOpening(pct / 100)"
        />
      </div>
      <UiSegmented
        variant="chips"
        label="开度预设"
        :model-value="asked"
        :options="PRESETS"
        @update:model-value="(pct) => actions.setSpillwayOpening(pct / 100)"
      />
    </div>

    <div class="ui-section">
      <h3 class="ui-section__title">泄流状态</h3>
      <div class="ui-stats">
        <UiStat label="泄量" :value="whole(gate.discharge)" unit="m³/s" :tone="gate.discharge > 0 ? 'accent' : undefined" />
        <UiStat label="堰顶以上水头" :value="fixed(gate.head, 2)" unit="m" />
        <UiStat label="闸孔流速" :value="fixed(gate.velocity, 1)" unit="m/s" />
        <UiStat label="流态" :value="gate.regime || '—'" />
      </div>
    </div>
  </UiPanel>
</template>

<style>
.ui-gate {
  display: flex;
  align-items: center;
  gap: 14px;
}

.ui-gate__draw {
  flex: none;
  border-radius: var(--ui-radius-sm);
  background: var(--ui-inset);
  border: 1px solid var(--ui-line);
}

.ui-gate__bay {
  fill: rgba(255, 255, 255, 0.03);
}

.ui-gate__flow {
  fill: rgba(60, 200, 232, 0.5);
}

.ui-gate__leaf {
  fill: rgba(238, 243, 248, 0.2);
  stroke: rgba(238, 243, 248, 0.75);
  stroke-width: 1.5;
}

.ui-gate__rib {
  fill: none;
  stroke: rgba(238, 243, 248, 0.4);
  stroke-width: 1;
}

.ui-gate__asked {
  fill: none;
  stroke: var(--ui-text);
  stroke-width: 1.25;
  stroke-dasharray: 3 3;
}

.ui-gate__pier {
  fill: rgba(238, 243, 248, 0.3);
}

.ui-gate__sill {
  fill: none;
  stroke: rgba(238, 243, 248, 0.55);
  stroke-width: 1.5;
  stroke-linecap: round;
}

.ui-gate__read {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.ui-gate__line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ui-gate__label {
  font-size: 12px;
  color: var(--ui-text-2);
}

.ui-gate__value {
  font-size: 30px;
  font-weight: 600;
  line-height: 1.2;
}

.ui-gate__value small {
  margin-left: 3px;
  font-size: 14px;
  font-weight: 400;
  color: var(--ui-text-2);
}

.ui-gate__bar {
  position: relative;
  height: 8px;
  margin: 8px 0 7px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.14);
}

.ui-gate__fill {
  position: absolute;
  inset: 0 auto 0 0;
  min-width: 0;
  border-radius: 4px;
  background: var(--ui-accent);
  transition: width 120ms linear;
}

.ui-gate__tick {
  position: absolute;
  top: -4px;
  bottom: -4px;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: #fff;
  box-shadow: 0 0 0 1.5px rgba(8, 12, 18, 0.7);
  transition: left 180ms var(--ui-ease);
}

.ui-gate__line--foot {
  font-size: 11.5px;
  color: var(--ui-text-2);
}

.ui-gate__line--foot span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.ui-gate__key {
  display: inline-block;
}

.ui-gate__key--fill {
  width: 12px;
  height: 4px;
  border-radius: 2px;
  background: var(--ui-accent);
}

.ui-gate__key--tick {
  width: 2px;
  height: 11px;
  border-radius: 1px;
  background: #fff;
}
</style>
