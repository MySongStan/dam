<script setup lang="ts">
/**
 * The interface over the 3D scene: a top bar with the key figures, a rail of
 * business modules to the left with one panel open at a time, a drawer of
 * scene settings to the right, the view presets at the bottom and the colour
 * legends that belong to what is shown.
 *
 * The root lets the pointer through; only the bars and panels take it, so the
 * scene can be dragged wherever nothing covers it.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch, type Component } from 'vue'
import './hud.css'
import type { SceneUi, UiViewId } from './SceneUi'
import { fixed, whole } from './format'
import UiIcon, { type UiIconName } from './controls/UiIcon.vue'
import UiLegend from './controls/UiLegend.vue'
import UiSegmented from './controls/UiSegmented.vue'
import DamFePanel from './panels/DamFePanel.vue'
import DownstreamPanel from './panels/DownstreamPanel.vue'
import RoutingPanel from './panels/RoutingPanel.vue'
import SettingsDrawer from './panels/SettingsDrawer.vue'
import SpillwayPanel from './panels/SpillwayPanel.vue'
import TowerPanel from './panels/TowerPanel.vue'
import WaterPanel from './panels/WaterPanel.vue'

const props = defineProps<{ ui: SceneUi }>()

const state = props.ui.state
const actions = props.ui.actions

type ModuleId = 'water' | 'spillway' | 'routing' | 'downstream' | 'tower' | 'damfe'

const PANELS: Record<ModuleId, Component> = {
  water: WaterPanel,
  spillway: SpillwayPanel,
  routing: RoutingPanel,
  downstream: DownstreamPanel,
  tower: TowerPanel,
  damfe: DamFePanel
}

interface ModuleEntry {
  id: ModuleId
  label: string
  icon: UiIconName
  /** Something of the module is going on in the scene. */
  live: boolean
}

const modules = computed<ModuleEntry[]>(() => {
  const list: ModuleEntry[] = []
  if (state.water.available) list.push({ id: 'water', label: '库区水位', icon: 'water', live: state.water.rising })
  list.push({ id: 'spillway', label: '泄洪闸门', icon: 'gate', live: state.spillway.open || state.spillway.gatePct > 0 })
  if (state.routing.available) list.push({ id: 'routing', label: '调洪演算', icon: 'routing', live: state.routing.running })
  list.push({ id: 'downstream', label: '下游淹没', icon: 'downstream', live: state.downstream.shown || state.downstream.status.building })
  if (state.tower.layerCount > 0) list.push({ id: 'tower', label: '进水塔', icon: 'tower', live: state.tower.playing })
  list.push({ id: 'damfe', label: '坝体有限元', icon: 'voxel', live: state.damFe.shown })
  return list
})

const openModule = ref<ModuleId | null>(null)
const openPanel = computed(() => (openModule.value ? PANELS[openModule.value] : null))
const drawerOpen = ref(false)
const lastView = ref<UiViewId | null>(null)

function toggleModule(id: ModuleId) {
  openModule.value = openModule.value === id ? null : id
}

// A module that goes away takes its panel with it.
watch(modules, (list) => {
  if (openModule.value && !list.some((item) => item.id === openModule.value)) openModule.value = null
})

function flyTo(id: UiViewId) {
  lastView.value = id
  actions.flyToView(id)
}

const DAY_NIGHT: Array<{ id: 'day' | 'night'; label: string; icon: UiIconName }> = [
  { id: 'day', label: '白天', icon: 'sun' },
  { id: 'night', label: '夜间', icon: 'moon' }
]

const DAM_FE_MODES = [
  { id: 'original' as const, label: '原始模型' },
  { id: 'voxel' as const, label: '体素有限元' }
]

const downstreamFlow = computed(() =>
  state.downstream.shown ? state.downstream.status.discharge : state.spillway.discharge + state.downstream.baseFlow
)

const waterLegend = computed(() => state.water.depthShown && state.water.rise > 0 && state.water.depthClasses.length > 0)
const downstreamLegend = computed(
  () => state.downstream.shown && state.downstream.depth && state.downstream.depthClasses.length > 0
)
const damFeStressLegend = computed(
  () =>
    state.damFe.shown &&
    (state.damFe.view === 'stress' || state.damFe.view === 'wireframe') &&
    state.damFe.stressLegend.length > 0
)
const damFeTimeSeriesShown = computed(
  () =>
    state.damFe.shown &&
    state.damFe.timeSeries &&
    state.damFe.timeSeriesSteps > 0 &&
    !state.damFe.timeSeriesLoading &&
    !state.damFe.timeSeriesError
)
const damFeTimeSeriesDate = computed(
  () => state.damFe.timeSeriesTimes[state.damFe.timeSeriesStep] ?? ''
)
const damFeTimeSeriesWater = computed(
  () => state.damFe.timeSeriesWaterLevelsM[state.damFe.timeSeriesStep] ?? null
)

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || !state.ready) return
  if (openModule.value) openModule.value = null
  else if (drawerOpen.value) drawerOpen.value = false
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="ui-hud" :class="{ 'ui-hud--drawer': drawerOpen }">
    <Transition name="ui-fade" appear>
      <div v-if="state.ready" class="ui-hud__layer">
        <div class="ui-hud__scrim" />

        <!-- Top bar -->
        <header class="ui-top">
          <div class="ui-brand ui-glass">
            <span class="ui-brand__mark"><UiIcon name="dam" /></span>
            <span class="ui-brand__text">
              <span class="ui-brand__title">米市水库</span>
              <span class="ui-brand__sub">三维场景模拟</span>
            </span>
          </div>

          <dl class="ui-figures ui-glass">
            <div class="ui-figure">
              <dt>库水位</dt>
              <dd>
                {{ fixed(state.water.elevation, 2) }}<small>m</small>
              </dd>
            </div>
            <div class="ui-figure">
              <dt>闸门开度</dt>
              <dd>
                {{ whole(state.spillway.gatePct) }}<small>%</small>
              </dd>
            </div>
            <div class="ui-figure" :class="{ 'ui-figure--live': state.spillway.discharge > 0 }">
              <dt>泄量</dt>
              <dd>
                {{ whole(state.spillway.discharge) }}<small>m³/s</small>
              </dd>
            </div>
            <div class="ui-figure">
              <dt>下游流量</dt>
              <dd>
                {{ whole(downstreamFlow) }}<small>m³/s</small>
              </dd>
            </div>
          </dl>

          <div class="ui-tools ui-glass">
            <UiSegmented
              class="ui-tools__damfe"
              label="大坝显示模型"
              :model-value="state.damFe.mode"
              :options="DAM_FE_MODES"
              data-action="damfe-mode"
              @update:model-value="(id) => actions.setDamFeMode(id)"
            />
            <span
              v-if="state.damFe.loading"
              class="ui-tools__loading"
              role="status"
              aria-label="正在加载体素有限元数据"
            >
              <i class="ui-fe-spinner" />
            </span>
            <UiSegmented
              class="ui-tools__daynight"
              label="白天或夜间"
              :model-value="state.time.night ? 'night' : 'day'"
              :options="DAY_NIGHT"
              @update:model-value="(id) => actions.setNight(id === 'night')"
            />
            <button
              type="button"
              class="ui-btn ui-tools__settings"
              :class="{ 'ui-btn--outline': drawerOpen }"
              data-action="settings"
              :aria-expanded="drawerOpen"
              @click="drawerOpen = !drawerOpen"
            >
              <UiIcon name="settings" :size="18" />场景设置
            </button>
          </div>
        </header>

        <!-- Business modules -->
        <nav class="ui-rail ui-glass" aria-label="业务模块">
          <button
            v-for="item in modules"
            :key="item.id"
            type="button"
            class="ui-rail__item"
            :class="{ 'ui-rail__item--active': openModule === item.id }"
            :data-module="item.id"
            :aria-expanded="openModule === item.id"
            @click="toggleModule(item.id)"
          >
            <span class="ui-rail__icon">
              <UiIcon :name="item.icon" :size="22" />
              <span v-if="item.live && openModule !== item.id" class="ui-rail__dot" role="img" aria-label="运行中" />
            </span>
            <span class="ui-rail__label">{{ item.label }}</span>
          </button>
        </nav>

        <Transition name="ui-dock">
          <component
            :is="openPanel"
            v-if="openModule && openPanel"
            :key="openModule"
            :ui="ui"
            class="ui-dock"
            :class="`ui-dock--${openModule}`"
            @close="openModule = null"
          />
        </Transition>

        <!-- Scene settings -->
        <Transition name="ui-drawer">
          <SettingsDrawer v-if="drawerOpen" :ui="ui" class="ui-drawer" @close="drawerOpen = false" />
        </Transition>

        <!-- View presets -->
        <div v-if="state.views.length" class="ui-views ui-glass" role="group" aria-label="视角">
          <span class="ui-views__label">视角</span>
          <button
            v-for="view in state.views"
            :key="view.id"
            type="button"
            class="ui-views__item"
            :class="{ 'ui-views__item--last': lastView === view.id }"
            :data-view="view.id"
            @click="flyTo(view.id)"
          >
            {{ view.label }}
          </button>
        </div>

        <!-- Legends of what is drawn -->
        <TransitionGroup tag="div" name="ui-legend" class="ui-legends">
          <UiLegend v-if="waterLegend" key="water" title="库区淹没水深" :classes="state.water.depthClasses" />
          <UiLegend v-if="downstreamLegend" key="downstream" title="下游淹没水深" :classes="state.downstream.depthClasses" />
          <UiLegend
            v-if="damFeStressLegend"
            key="damfe-stress"
            title="坝体 von Mises 应力 MPa（模拟数据）"
            :classes="state.damFe.stressLegend"
          />
          <div v-if="state.damFe.shown" key="damfe-info" class="ui-legend ui-glass ui-fe-legend" role="note">
            <div class="ui-legend__title">
              坝体{{ state.damFe.dataset === 'solid2m' ? '实体' : '体素' }}有限元 <em>模拟数据</em>
            </div>
            <div class="ui-legend__line">
              {{ state.damFe.dataset === 'solid2m' ? '2 m 实体' : '1 m 表面壳' }} ·
              {{ whole(state.damFe.cellCount) }} 单元 · {{ whole(state.damFe.nodeCount) }} 节点 ·
              {{ state.damFe.view === 'stress' ? '应力云图' : state.damFe.view === 'wireframe' ? '线框' : '普通体素' }}
            </div>
            <div v-if="state.damFe.deform" class="ui-legend__line">
              变形放大 ×{{ whole(state.damFe.deformScale) }} · 显示最大位移
              {{ fixed(state.damFe.maxDisplacementM * state.damFe.deformScale, 2) }} m
            </div>
            <div v-else class="ui-legend__line">变形已关闭 · {{ state.damFe.dataset === 'solid2m' ? '实体' : '体素' }}已复位</div>
            <div v-if="damFeTimeSeriesShown" class="ui-legend__line" data-role="damfe-ts-legend">
              时间序列 {{ state.damFe.timeSeriesStep + 1 }}/{{ state.damFe.timeSeriesSteps }} ·
              {{ damFeTimeSeriesDate }} · 模拟水位 {{ fixed(damFeTimeSeriesWater, 1) }} m
              {{ state.damFe.timeSeriesPlaying ? ' · 播放中' : '' }}
            </div>
          </div>
          <div v-if="state.damFe.error" key="damfe-error" class="ui-note ui-note--red ui-glass ui-fe-alert" role="alert">
            <UiIcon name="warn" :size="16" />
            <div class="ui-fe-alert__text">
              <strong>体素有限元加载失败</strong>
              <span>{{ state.damFe.error }}</span>
            </div>
            <button type="button" class="ui-btn" @click="actions.retryDamFe()">重试</button>
          </div>
        </TransitionGroup>
      </div>
    </Transition>
  </div>
</template>

<style>
.ui-hud {
  container: ui-hud / size;
}

.ui-hud__layer {
  position: absolute;
  inset: 0;
}

/* A little shade behind the top bar, so it holds over a bright sky. */
.ui-hud__scrim {
  position: absolute;
  inset: 0 0 auto 0;
  height: 120px;
  background: linear-gradient(to bottom, rgba(6, 10, 16, 0.34), rgba(6, 10, 16, 0));
}

/* --- Top bar --- */

.ui-top {
  position: absolute;
  inset: var(--ui-gap) var(--ui-gap) auto var(--ui-gap);
  height: 56px;
  display: flex;
  align-items: stretch;
  justify-content: space-between;
}

.ui-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 18px 0 12px;
}

.ui-brand__mark {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: var(--ui-accent-soft);
  box-shadow: inset 0 0 0 1px var(--ui-accent-line);
  color: var(--ui-accent);
}

.ui-brand__text {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.ui-brand__title {
  font-size: 17px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: 0.08em;
}

.ui-brand__sub {
  font-size: 11px;
  line-height: 1.2;
  letter-spacing: 0.16em;
  color: var(--ui-text-2);
}

.ui-figures {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  margin: 0;
  padding: 0 6px;
}

.ui-figure {
  display: flex;
  flex-direction: column;
  justify-content: center;
  min-width: 124px;
  padding: 0 16px;
}

.ui-figure + .ui-figure {
  border-left: 1px solid var(--ui-line);
}

.ui-figure dt {
  font-size: 11.5px;
  line-height: 1.3;
  color: var(--ui-text-2);
}

.ui-figure dd {
  margin: 0;
  font-size: 21px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  transition: color 200ms var(--ui-ease);
}

.ui-figure dd small {
  margin-left: 4px;
  font-size: 11px;
  font-weight: 400;
  color: var(--ui-text-2);
}

.ui-figure--live dd {
  color: var(--ui-accent-strong);
}

.ui-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
}

.ui-tools__daynight .ui-seg__item {
  min-height: 30px;
  padding: 0 10px;
}

.ui-tools__damfe .ui-seg__item {
  min-height: 30px;
  padding: 0 9px;
}

.ui-tools__loading {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
}

.ui-tools__settings {
  min-height: 36px;
  padding: 0 12px;
}

/* Narrow windows: the name goes first, then the brand, so the figures and the switches stay whole. */
@container ui-hud (max-width: 1400px) {
  /* The control also lives in the 坝体有限元 panel, so it leaves the top bar before crowding the figures. */
  .ui-tools__damfe {
    display: none;
  }
}

@container ui-hud (max-width: 1120px) {
  .ui-brand {
    padding: 0 11px;
  }

  .ui-brand__text {
    display: none;
  }

  .ui-figure {
    min-width: 96px;
    padding: 0 12px;
  }
}

@container ui-hud (max-width: 860px) {
  .ui-brand {
    display: none;
  }

  .ui-tools {
    margin-left: auto;
  }

  .ui-figures {
    left: 0;
    transform: none;
  }

  .ui-figure {
    min-width: 0;
    padding: 0 10px;
  }

  .ui-figure dd {
    font-size: 17px;
  }
}

/* --- Rail of modules --- */

.ui-rail {
  position: absolute;
  top: var(--ui-top);
  left: var(--ui-gap);
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 68px;
  padding: 6px;
}

.ui-rail__item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: 100%;
  height: 58px;
  border-radius: 9px;
  color: var(--ui-text-2);
  transition:
    background-color 150ms var(--ui-ease),
    color 150ms var(--ui-ease);
}

.ui-rail__item:hover {
  background: var(--ui-fill-hover);
  color: var(--ui-text);
}

.ui-rail__item:active {
  background: var(--ui-fill-active);
}

.ui-rail__item--active,
.ui-rail__item--active:hover {
  background: var(--ui-accent-soft);
  box-shadow: inset 0 0 0 1px var(--ui-accent-line);
  color: var(--ui-accent-strong);
}

.ui-rail__icon {
  position: relative;
  display: block;
}

.ui-rail__label {
  font-size: 11px;
  line-height: 1.2;
  white-space: nowrap;
}

.ui-rail__item--active .ui-rail__label {
  font-weight: 500;
}

.ui-rail__dot {
  position: absolute;
  top: -3px;
  right: -7px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ui-accent);
  box-shadow: 0 0 0 2px rgba(12, 18, 26, 0.9);
}

.ui-rail__dot::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background: var(--ui-accent);
  animation: ui-ping 1.8s var(--ui-ease) infinite;
}

@keyframes ui-ping {
  0% {
    transform: scale(1);
    opacity: 0.7;
  }
  70%,
  100% {
    transform: scale(2.6);
    opacity: 0;
  }
}

/* --- The open panel, beside the rail --- */

.ui-dock {
  position: absolute;
  top: var(--ui-top);
  left: calc(var(--ui-gap) + 68px + 10px);
  width: 340px;
  max-height: calc(100% - var(--ui-top) - var(--ui-gap));
}

.ui-dock--routing {
  width: 408px;
}

/* Narrow screens: the panel would reach under the view presets, so it stops above them. */
@container ui-hud (max-width: 1440px) {
  .ui-dock {
    max-height: calc(100% - var(--ui-top) - 68px);
  }
}

.ui-drawer {
  position: absolute;
  top: var(--ui-top);
  right: var(--ui-gap);
  width: var(--ui-drawer-width);
  max-height: calc(100% - var(--ui-top) - var(--ui-gap));
}

/* --- View presets --- */

.ui-views {
  position: absolute;
  bottom: var(--ui-gap);
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 2px;
  height: 40px;
  padding: 0 5px 0 14px;
  border-radius: 20px;
}

.ui-views__label {
  margin-right: 8px;
  font-size: 12px;
  color: var(--ui-text-3);
  white-space: nowrap;
}

.ui-views__item {
  height: 30px;
  padding: 0 13px;
  border-radius: 15px;
  color: var(--ui-text-2);
  font-size: 13px;
  white-space: nowrap;
  transition:
    background-color 150ms var(--ui-ease),
    color 150ms var(--ui-ease);
}

.ui-views__item:hover {
  background: var(--ui-fill-hover);
  color: var(--ui-text);
}

.ui-views__item:active {
  background: var(--ui-fill-active);
}

.ui-views__item--last {
  background: var(--ui-fill-hover);
  box-shadow: inset 0 0 0 1px var(--ui-line-strong);
  color: var(--ui-text);
}

/* --- Legends --- */

.ui-legends {
  position: absolute;
  right: var(--ui-gap);
  bottom: var(--ui-gap);
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  transition:
    right 200ms var(--ui-ease),
    bottom 200ms var(--ui-ease);
}

/* Beside the open drawer, and above the view presets it would otherwise run into. */
.ui-hud--drawer .ui-legends {
  right: calc(var(--ui-gap) + var(--ui-drawer-width) + 12px);
  bottom: 68px;
}

.ui-legend__title em {
  margin-left: 6px;
  font-style: normal;
  font-size: 11px;
  font-weight: 400;
  color: var(--ui-amber);
}

.ui-legend__line {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ui-text-2);
  white-space: nowrap;
}

.ui-legend__line + .ui-legend__line {
  margin-top: 2px;
}

.ui-fe-alert {
  align-items: center;
  max-width: 360px;
}

.ui-fe-alert__text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  font-weight: 400;
}

.ui-fe-alert__text strong {
  font-weight: 600;
}

.ui-fe-alert .ui-btn {
  flex: none;
  min-height: 28px;
  padding: 0 10px;
  font-size: 12px;
}

/* --- Motion --- */

.ui-fade-enter-active,
.ui-fade-leave-active {
  transition: opacity 320ms var(--ui-ease);
}

.ui-fade-enter-from,
.ui-fade-leave-to {
  opacity: 0;
}

.ui-dock-enter-active,
.ui-drawer-enter-active,
.ui-legend-enter-active {
  transition:
    opacity 200ms var(--ui-ease),
    transform 200ms var(--ui-ease);
}

.ui-dock-leave-active,
.ui-drawer-leave-active,
.ui-legend-leave-active {
  transition:
    opacity 130ms ease-in,
    transform 130ms ease-in;
}

.ui-dock-enter-from,
.ui-dock-leave-to {
  opacity: 0;
  transform: translateX(-10px);
}

.ui-drawer-enter-from,
.ui-drawer-leave-to {
  opacity: 0;
  transform: translateX(10px);
}

.ui-legend-enter-from,
.ui-legend-leave-to {
  opacity: 0;
  transform: translateY(6px);
}

.ui-legend-leave-active {
  position: absolute;
  right: 0;
}
</style>
