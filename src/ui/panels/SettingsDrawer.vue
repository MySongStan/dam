<script setup lang="ts">
import { computed } from 'vue'
import type { SceneUi } from '../SceneUi'
import { clock, fixed, hourPeriod, monthDay, moonName, whole } from '../format'
import { timeBandGradient } from '../../lib/SunColorRamp'
import { hasIcon } from '../controls/UiIcon.vue'
import UiPanel from '../controls/UiPanel.vue'
import UiSegmented from '../controls/UiSegmented.vue'
import UiSlider from '../controls/UiSlider.vue'
import UiSwitch from '../controls/UiSwitch.vue'
import UiTimeBand from '../controls/UiTimeBand.vue'

const props = defineProps<{ ui: SceneUi }>()
defineEmits<{ close: [] }>()

const state = props.ui.state
const actions = props.ui.actions

const HOURS = [
  { id: 6.5, label: '日出', title: '6:30' },
  { id: 12, label: '正午', title: '12:00' },
  { id: 17.5, label: '傍晚', title: '17:30' },
  { id: 21, label: '夜晚', title: '21:00' }
]
const hourPreset = computed(() => HOURS.find((item) => Math.abs(item.id - state.time.hour) < 0.05)?.id ?? null)
/** The day's sunlight colours at the site for the date the scene stands on. */
const sunBand = computed(() => timeBandGradient(state.time.year, state.time.day))
const timeText = computed(() => `${clock(state.time.hour)} ${hourPeriod(state.time.hour)}`)

const weatherOptions = computed(() =>
  state.weather.kinds.map((kind) => ({ id: kind.id, label: kind.label, icon: hasIcon(kind.id) ? kind.id : undefined }))
)

/**
 * The lit part of the moon's disc as a path: the limb on the lit side, closed
 * by the terminator, an ellipse that thins to a line at the quarters.
 */
const moon = computed(() => {
  const phase = ((state.night.moonPhase % 1) + 1) % 1
  const r = 8
  const cx = 10
  const cy = 10
  const k = Math.cos(phase * 2 * Math.PI) // 1 new, -1 full
  const rx = Math.max(Math.abs(k) * r, 0.01)
  const waxing = phase <= 0.5
  const limb = waxing ? 1 : 0
  // Crescent: the terminator bows toward the lit limb. Gibbous: away from it.
  const terminator = k > 0 ? (waxing ? 0 : 1) : waxing ? 1 : 0
  const lit = `M${cx} ${cy - r}A${r} ${r} 0 0 ${limb} ${cx} ${cy + r}A${rx.toFixed(2)} ${r} 0 0 ${terminator} ${cx} ${cy - r}z`
  return { lit, name: moonName(phase), share: Math.round(((1 - k) / 2) * 100) }
})
</script>

<template>
  <UiPanel title="场景设置" icon="settings" @close="$emit('close')">
    <div class="ui-section">
      <h3 class="ui-section__title">时间</h3>
      <div class="ui-field">
        <div class="ui-field__head">
          <span>时刻<template v-if="state.time.night"> · 夜景中</template></span>
          <span class="ui-set__big">
            {{ clock(state.time.hour) }}<small class="ui-set__period">{{ hourPeriod(state.time.hour) }}</small>
          </span>
        </div>
        <UiTimeBand
          :model-value="state.time.hour"
          :min="0"
          :max="24"
          :step="0.1"
          label="时刻"
          :value-text="timeText"
          :gradient="sunBand"
          @update:model-value="(value) => actions.setHour(value)"
        />
      </div>
      <UiSegmented variant="chips" label="时刻预设" :model-value="hourPreset" :options="HOURS" @update:model-value="(value) => actions.setHour(value)" />
      <div class="ui-field">
        <div class="ui-field__head">
          <span>日期</span>
          <span class="ui-field__value">
            {{ monthDay(state.time.year, state.time.day) }} <small>{{ state.time.year }} 年第 {{ state.time.day }} 天</small>
          </span>
        </div>
        <UiSlider
          :model-value="state.time.day"
          :min="1"
          :max="state.time.daysInYear"
          :step="1"
          label="日期"
          :value-text="monthDay(state.time.year, state.time.day)"
          @update:model-value="(value) => actions.setDay(value)"
        />
      </div>
    </div>

    <div class="ui-section">
      <h3 class="ui-section__title">天气</h3>
      <UiSegmented stack label="天气" :model-value="state.weather.kind" :options="weatherOptions" @update:model-value="(value) => actions.setWeather(value)" />
    </div>

    <div class="ui-section">
      <h3 class="ui-section__title">季节</h3>
      <UiSegmented label="季节" :model-value="state.season.id" :options="state.season.options" @update:model-value="(value) => actions.setSeason(value)" />
      <UiSwitch :model-value="state.season.followsDate" hint="手动选择季节后自动关闭" @update:model-value="(value) => actions.setSeasonFollowsDate(value)">
        跟随日期
      </UiSwitch>
      <UiSwitch :model-value="state.season.autoCycle" @update:model-value="(value) => actions.setSeasonAutoCycle(value)">自动轮换</UiSwitch>
      <div class="ui-field" :class="{ 'ui-field--disabled': !state.season.autoCycle }">
        <div class="ui-field__head">
          <span>轮换周期</span>
          <span class="ui-field__value">{{ whole(state.season.cycleSeconds) }} <small>秒 / 四季</small></span>
        </div>
        <UiSlider
          :model-value="state.season.cycleSeconds"
          :min="8"
          :max="120"
          :step="1"
          :disabled="!state.season.autoCycle"
          label="季节轮换周期"
          :value-text="`${whole(state.season.cycleSeconds)} 秒`"
          @update:model-value="(value) => actions.setSeasonCycleSeconds(value)"
        />
      </div>
    </div>

    <div class="ui-section">
      <h3 class="ui-section__title">夜间</h3>
      <UiSwitch :model-value="state.night.lights" hint="入夜后道路与坝区的灯" @update:model-value="(value) => actions.setNightLights(value)">夜间灯光</UiSwitch>
      <div class="ui-field" :class="{ 'ui-field--disabled': !state.night.lights }">
        <div class="ui-field__head">
          <span>灯光亮度</span>
          <span class="ui-field__value">{{ fixed(state.night.lightIntensity, 2) }} <small>×</small></span>
        </div>
        <UiSlider
          :model-value="state.night.lightIntensity"
          :min="0"
          :max="3"
          :step="0.05"
          :disabled="!state.night.lights"
          label="灯光亮度"
          :value-text="`${fixed(state.night.lightIntensity, 2)} 倍`"
          @update:model-value="(value) => actions.setNightLightIntensity(value)"
        />
      </div>
      <UiSwitch v-if="state.night.roadHighlightAvailable" :model-value="state.night.roadHighlight" @update:model-value="(value) => actions.setRoadHighlight(value)">
        道路夜间高亮
      </UiSwitch>

      <div class="ui-moon">
        <svg class="ui-moon__disc" viewBox="0 0 20 20" width="36" height="36" aria-hidden="true">
          <circle cx="10" cy="10" r="8" class="ui-moon__dark" />
          <path :d="moon.lit" class="ui-moon__lit" />
          <circle cx="10" cy="10" r="8" class="ui-moon__rim" />
        </svg>
        <div class="ui-moon__text">
          <span class="ui-moon__name">{{ moon.name }}</span>
          <span class="ui-moon__share">月相 · 亮面 {{ moon.share }}%</span>
        </div>
      </div>
      <UiSwitch :model-value="state.night.moonFollowsDate" hint="手动调节月相后自动关闭" @update:model-value="(value) => actions.setMoonFollowsDate(value)">
        月相跟随日期
      </UiSwitch>
      <div class="ui-field">
        <div class="ui-field__head">
          <span>月相</span>
          <span class="ui-field__value">{{ fixed(state.night.moonPhase, 2) }}</span>
        </div>
        <UiSlider
          :model-value="state.night.moonPhase"
          :min="0"
          :max="1"
          :step="0.01"
          label="月相"
          :value-text="moon.name"
          @update:model-value="(value) => actions.setMoonPhase(value)"
        />
      </div>
    </div>

    <div v-if="state.clouds.available" class="ui-section">
      <h3 class="ui-section__title">云</h3>
      <UiSwitch :model-value="state.clouds.visible" @update:model-value="(value) => actions.setCloudsVisible(value)">显示云层</UiSwitch>
      <div class="ui-field" :class="{ 'ui-field--disabled': !state.clouds.visible }">
        <div class="ui-field__head">
          <span>云量</span>
          <span class="ui-field__value">{{ whole(state.clouds.coverage * 100) }} <small>%</small></span>
        </div>
        <UiSlider
          :model-value="state.clouds.coverage"
          :min="0"
          :max="1"
          :step="0.01"
          :disabled="!state.clouds.visible"
          label="云量"
          :value-text="`${whole(state.clouds.coverage * 100)}%`"
          @update:model-value="(value) => actions.setCloudCoverage(value)"
        />
      </div>
    </div>
  </UiPanel>
</template>

<style>
.ui-set__big {
  display: inline-flex;
  align-items: baseline;
  font-size: 20px;
  font-weight: 600;
  line-height: 1.1;
  color: var(--ui-text);
}

.ui-set__period {
  margin-left: 6px;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.02em;
  color: var(--ui-text-2);
}

.ui-moon {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 2px;
  padding: 8px 10px;
  border-radius: var(--ui-radius-sm);
  background: var(--ui-fill);
}

.ui-moon__disc {
  flex: none;
}

.ui-moon__dark {
  fill: rgba(255, 255, 255, 0.08);
}

.ui-moon__lit {
  fill: #f1ecd6;
}

.ui-moon__rim {
  fill: none;
  stroke: rgba(255, 255, 255, 0.3);
  stroke-width: 0.75;
}

.ui-moon__text {
  display: flex;
  flex-direction: column;
}

.ui-moon__name {
  font-size: 14px;
  font-weight: 600;
}

.ui-moon__share {
  font-size: 11.5px;
  color: var(--ui-text-2);
}
</style>
