<script setup lang="ts">
import { computed } from 'vue'
import type { SceneUi } from '../SceneUi'
import { fixed } from '../format'
import UiIcon from '../controls/UiIcon.vue'
import UiPanel from '../controls/UiPanel.vue'
import UiSlider from '../controls/UiSlider.vue'
import UiSwitch from '../controls/UiSwitch.vue'

const props = defineProps<{ ui: SceneUi }>()
defineEmits<{ close: [] }>()

const water = computed(() => props.ui.state.water)
const actions = props.ui.actions

/**
 * The characteristic levels from the highest down, with the water put in its
 * place among them: the list reads like the staff gauge at the dam.
 */
const gauge = computed(() => {
  const levels = [...water.value.levels].sort((a, b) => b.elevation - a.elevation)
  const elevation = water.value.elevation
  type Row =
    | { kind: 'level'; key: string; name: string; elevation: number; color: string; delta: number; wet: boolean }
    | { kind: 'water'; key: string; elevation: number }
  const rows: Row[] = []
  let placed = elevation == null
  for (const level of levels) {
    const wet = level.delta >= 0
    if (!placed && wet) {
      rows.push({ kind: 'water', key: '__water', elevation: elevation! })
      placed = true
    }
    rows.push({ kind: 'level', key: level.id, name: level.name, elevation: level.elevation, color: level.color, delta: level.delta, wet })
  }
  if (!placed) rows.push({ kind: 'water', key: '__water', elevation: elevation! })
  return rows
})

/** How far the water stands from a level; at the level itself (to the centimetre) it has reached it. */
function gapText(delta: number): string {
  if (Math.abs(delta) < 0.005) return '已达'
  return delta > 0 ? `已超 ${fixed(delta, 2)} m` : `差 ${fixed(-delta, 2)} m`
}

/** The next level the water has yet to reach, to say in one line where it stands. */
const standing = computed(() => {
  const levels = [...water.value.levels].sort((a, b) => a.elevation - b.elevation)
  if (water.value.elevation == null || levels.length === 0) return null
  const reached = levels.filter((level) => level.delta >= 0).pop()
  const next = levels.find((level) => level.delta < 0)
  return { reached, next }
})
</script>

<template>
  <UiPanel title="库区水位" icon="water" @close="$emit('close')">
    <div class="ui-section">
      <div class="ui-water-hero">
        <div>
          <div class="ui-water-hero__label">当前库水位</div>
          <div class="ui-water-hero__value">
            {{ fixed(water.elevation, 2) }}<small>m</small>
          </div>
        </div>
        <div class="ui-water-hero__side">
          <span class="ui-tag" :class="{ 'ui-tag--live': water.rising }">{{ water.rising ? '上涨中' : '静止' }}</span>
          <span v-if="standing?.next" class="ui-water-hero__next">
            距{{ standing.next.name }} {{ fixed(-standing.next.delta, 2) }} m
          </span>
          <span v-else-if="standing?.reached" class="ui-water-hero__next ui-water-hero__next--over">
            已超{{ standing.reached.name }}
          </span>
        </div>
      </div>

      <div class="ui-field">
        <div class="ui-field__head">
          <span>水位上涨</span>
          <span class="ui-field__value">
            上涨 {{ fixed(water.rise, 1) }} m <small>/ {{ fixed(water.maxRise, 0) }} m</small>
          </span>
        </div>
        <UiSlider
          :model-value="water.rise"
          :min="0"
          :max="water.maxRise"
          :step="0.1"
          label="水位上涨"
          :value-text="`${fixed(water.rise, 1)} 米`"
          @update:model-value="(value) => actions.setWaterRise(value)"
        />
      </div>

      <div class="ui-btn-row">
        <button
          v-if="!water.rising"
          type="button"
          class="ui-btn ui-btn--primary ui-btn--block"
          data-action="water-play"
          @click="actions.playWaterRise()"
        >
          <UiIcon name="play" :size="16" />播放上涨
        </button>
        <button v-else type="button" class="ui-btn ui-btn--outline ui-btn--block" data-action="water-pause" @click="actions.pauseWaterRise()">
          <UiIcon name="pause" :size="16" />暂停
        </button>
        <button type="button" class="ui-btn" :disabled="water.rise <= 0 && !water.rising" @click="actions.resetWaterRise()">
          <UiIcon name="reset" :size="16" />复位
        </button>
      </div>

      <div class="ui-field">
        <div class="ui-field__head">
          <span>上涨速度</span>
          <span class="ui-field__value">{{ fixed(water.speed, 1) }} <small>m/s</small></span>
        </div>
        <UiSlider
          :model-value="water.speed"
          :min="0.2"
          :max="20"
          :step="0.1"
          label="上涨速度"
          :value-text="`${fixed(water.speed, 1)} 米每秒`"
          @update:model-value="(value) => actions.setWaterRiseSpeed(value)"
        />
      </div>
    </div>

    <div v-if="water.levels.length" class="ui-section">
      <h3 class="ui-section__title">特征水位 <em>高程 m</em></h3>
      <ol class="ui-gauge">
        <li
          v-for="row in gauge"
          :key="row.key"
          class="ui-gauge__row"
          :class="row.kind === 'water' ? 'ui-gauge__row--water' : { 'ui-gauge__row--wet': row.wet }"
        >
          <template v-if="row.kind === 'water'">
            <span class="ui-gauge__spine"><i /></span>
            <span class="ui-gauge__name">当前水位</span>
            <span class="ui-gauge__elev">{{ fixed(row.elevation, 2) }}</span>
          </template>
          <template v-else>
            <span class="ui-gauge__spine"><i :style="{ background: row.color }" /></span>
            <span class="ui-gauge__name">{{ row.name }}</span>
            <span class="ui-gauge__elev">{{ fixed(row.elevation, 2) }}</span>
            <span class="ui-gauge__gap" :class="{ 'ui-gauge__gap--over': row.wet }">
              {{ gapText(row.delta) }}
            </span>
          </template>
        </li>
      </ol>
    </div>

    <div class="ui-section">
      <UiSwitch :model-value="water.gaugeShown" hint="在坝前绘出特征水位线与当前水位" @update:model-value="(value) => actions.setGaugeShown(value)">
        水位标尺
      </UiSwitch>
      <UiSwitch :model-value="water.depthShown" hint="按水深给淹没的地面着色" @update:model-value="(value) => actions.setWaterDepthShown(value)">
        淹没水深分级
      </UiSwitch>
    </div>
  </UiPanel>
</template>

<style>
.ui-water-hero {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
}

.ui-water-hero__label {
  font-size: 12px;
  color: var(--ui-text-2);
}

.ui-water-hero__value {
  font-size: 32px;
  font-weight: 600;
  line-height: 1.15;
  letter-spacing: -0.01em;
}

.ui-water-hero__value small {
  margin-left: 4px;
  font-size: 14px;
  font-weight: 400;
  color: var(--ui-text-2);
}

.ui-water-hero__side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
  padding-bottom: 4px;
}

.ui-water-hero__next {
  font-size: 12px;
  color: var(--ui-text-2);
}

.ui-water-hero__next--over {
  color: var(--ui-amber);
}

/* The levels as a staff gauge: a spine to the left, wet below the water. */
.ui-gauge {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ui-gauge__row {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) 64px 92px;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding-right: 2px;
  font-size: 12.5px;
}

.ui-gauge__spine {
  position: relative;
  align-self: stretch;
  display: flex;
  align-items: center;
  justify-content: center;
}

.ui-gauge__spine::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 4px;
  margin-left: -2px;
  background: rgba(255, 255, 255, 0.12);
}

.ui-gauge__row:first-child .ui-gauge__spine::before {
  top: 4px;
  border-radius: 2px 2px 0 0;
}

.ui-gauge__row:last-child .ui-gauge__spine::before {
  bottom: 4px;
  border-radius: 0 0 2px 2px;
}

.ui-gauge__row--wet .ui-gauge__spine::before {
  background: rgba(60, 200, 232, 0.55);
}

.ui-gauge__row--water .ui-gauge__spine::before {
  background: linear-gradient(to bottom, rgba(255, 255, 255, 0.12) 50%, rgba(60, 200, 232, 0.55) 50%);
}

.ui-gauge__spine i {
  position: relative;
  width: 14px;
  height: 3px;
  border-radius: 1.5px;
  box-shadow: 0 0 0 1px rgba(8, 12, 18, 0.6);
}

.ui-gauge__name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ui-gauge__elev {
  text-align: right;
  color: var(--ui-text-2);
}

.ui-gauge__gap {
  text-align: right;
  color: rgba(238, 243, 248, 0.54);
  white-space: nowrap;
}

.ui-gauge__gap--over {
  color: var(--ui-amber);
  font-weight: 500;
}

.ui-gauge__row--water {
  grid-template-columns: 18px minmax(0, 1fr) auto;
  min-height: 28px;
  margin: 2px 0;
  border-radius: 6px;
  background: linear-gradient(to right, var(--ui-accent-soft), rgba(60, 200, 232, 0.04));
  color: var(--ui-accent-strong);
  font-weight: 600;
}

.ui-gauge__row--water .ui-gauge__spine i {
  width: 0;
  height: 0;
  border-radius: 0;
  box-shadow: none;
  border-style: solid;
  border-width: 5px 0 5px 7px;
  border-color: transparent transparent transparent var(--ui-accent);
  transform: translateX(2px);
}

.ui-gauge__row--water .ui-gauge__elev {
  padding-right: 8px;
  color: var(--ui-accent-strong);
}
</style>
