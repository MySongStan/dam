<script setup lang="ts">
import { computed } from 'vue'
import type { DamFeCutAxis, DamFeDataset, DamFeMode, DamFeView, SceneUi } from '../SceneUi'
import { fixed, whole, DASH } from '../format'
import UiIcon from '../controls/UiIcon.vue'
import UiPanel from '../controls/UiPanel.vue'
import UiSegmented from '../controls/UiSegmented.vue'
import UiSlider from '../controls/UiSlider.vue'
import UiStat from '../controls/UiStat.vue'
import UiSwitch from '../controls/UiSwitch.vue'

const props = defineProps<{ ui: SceneUi }>()
defineEmits<{ close: [] }>()

const fe = computed(() => props.ui.state.damFe)
const actions = props.ui.actions

const MODES: Array<{ id: DamFeMode; label: string }> = [
  { id: 'original', label: '原始模型' },
  { id: 'voxel', label: '体素有限元' }
]

const VIEWS: Array<{ id: DamFeView; label: string }> = [
  { id: 'plain', label: '普通体素' },
  { id: 'stress', label: '应力云图' },
  { id: 'wireframe', label: '线框' }
]

const DATASETS: Array<{ id: DamFeDataset; label: string }> = [
  { id: 'shell1m', label: '1m 表面壳' },
  { id: 'solid2m', label: '2m 实体' }
]

const CUT_AXES: Array<{ id: DamFeCutAxis; label: string }> = [
  { id: 'x', label: 'X' },
  { id: 'y', label: 'Y' },
  { id: 'z', label: 'Z' }
]

const percent = computed(() => Math.round(fe.value.progress * 100))

const loaded = computed(() => fe.value.cellCount > 0)

const datasetLabel = computed(() => (fe.value.dataset === 'solid2m' ? '2 m 实体' : '1 m 表面壳'))

const dataDir = computed(() =>
  fe.value.dataset === 'solid2m' ? 'public/models/dam_fe_solid_2m/' : 'public/models/dam_fe/'
)

const dataHint = computed(() =>
  fe.value.dataset === 'solid2m'
    ? '切换到“体素有限元”后读取 2 m 实体数据（外露面、内部单元、全部边线，约 120 MB），并隐藏原始大坝模型。'
    : '切换到“体素有限元”后读取 1 m 体素数据（约 26 MB），并隐藏原始大坝模型。'
)

const wireNote = computed(() =>
  fe.value.dataset === 'solid2m'
    ? '绘制 2 m 实体外露面线框（仅外表面边线，不填充表面），按所在单元的 von Mises 应力着色并随变形联动，与应力云图一致；表面遮挡背面与内部边线，内部 6.2M 条边线数据保留在内存中供后续剖切使用。'
    : '仅绘制有限元单元的外露面边线，不填充表面；边线颜色按所属单元的 von Mises 应力映射。'
)

const localSizeText = computed(() => {
  const [sx, sy, sz] = fe.value.localSize
  if (!(sx > 0 && sy > 0 && sz > 0)) return ''
  return `（局部 ${whole(sx)}×${whole(sy)}×${whole(sz)} m）`
})

const voxelLabel = computed(() => (fe.value.dataset === 'solid2m' ? '实体单元' : '体素单元'))
const deformHint = computed(() =>
  fe.value.dataset === 'solid2m'
    ? '按每个实体单元的平均位移移动外露面与线框，关闭即复位'
    : '按每个单元 8 个节点的平均位移移动体素，关闭即复位'
)

/** Largest element displacement after exaggeration, metres. */
const shownMaxDisp = computed(() => fe.value.maxDisplacementM * (fe.value.deform ? fe.value.deformScale : 0))

const rampStyle = computed(() => {
  const colors = fe.value.stressLegend.map((item) => item.color)
  if (colors.length === 0) return {}
  return { background: `linear-gradient(to right, ${colors.join(', ')})` }
})

const stressRangeText = computed(
  () => `${fixed(fe.value.stressMinMPa, 3)} – ${fixed(fe.value.stressMaxMPa, 2)} MPa`
)

/** The section cut reads the internal element field, which only the 2 m solid has. */
const cutSupported = computed(() => fe.value.loadedDataset === 'solid2m')

const cutExtent = computed(() => {
  const index = fe.value.cutAxis === 'x' ? 0 : fe.value.cutAxis === 'y' ? 1 : 2
  const loaded = fe.value.localSize[index]
  if (loaded > 0) return loaded
  // 2 m solid local Z-up bbox (x 658, y 542, z 120 m) before data is loaded.
  return [658, 542, 120][index]
})

const cutPositionShown = computed(() => Math.round(fe.value.cutPositionM))

const cutSideText = computed(() => {
  const axis = fe.value.cutAxis.toUpperCase()
  const pos = cutPositionShown.value
  return fe.value.cutFlipped ? `保留 ${axis} ≥ ${pos} m 一侧` : `保留 ${axis} ≤ ${pos} m 一侧`
})

const TS_SPEEDS: Array<{ id: string; label: string }> = [
  { id: '0.5', label: '0.5×' },
  { id: '1', label: '1×' },
  { id: '2', label: '2×' }
]

/** Time series is a 2 m solid dataset feature; the 1 m shell has no time-series file. */
const tsSupported = computed(() => fe.value.dataset === 'solid2m' && fe.value.loadedDataset === 'solid2m')
const tsSteps = computed(() => fe.value.timeSeriesSteps)
const tsStepShown = computed(() => Math.min(Math.max(fe.value.timeSeriesStep, 0), Math.max(tsSteps.value - 1, 0)))
const tsStepLabel = computed(() => `${tsStepShown.value + 1}/${Math.max(tsSteps.value, 0)}`)
const tsDate = computed(() => fe.value.timeSeriesTimes[tsStepShown.value] ?? DASH)
const tsWater = computed(() => fe.value.timeSeriesWaterLevelsM[tsStepShown.value] ?? null)
const tsStart = computed(() => fe.value.timeSeriesTimes[0] ?? '')
const tsEnd = computed(() => fe.value.timeSeriesTimes[fe.value.timeSeriesTimes.length - 1] ?? '')
const tsWaterMin = computed(() =>
  fe.value.timeSeriesWaterLevelsM.length ? Math.min(...fe.value.timeSeriesWaterLevelsM) : null
)
const tsWaterMax = computed(() =>
  fe.value.timeSeriesWaterLevelsM.length ? Math.max(...fe.value.timeSeriesWaterLevelsM) : null
)
const tsPercent = computed(() => Math.round(fe.value.timeSeriesProgress * 100))
const tsReady = computed(
  () =>
    tsSupported.value &&
    fe.value.timeSeries &&
    tsSteps.value > 0 &&
    !fe.value.timeSeriesLoading &&
    !fe.value.timeSeriesError
)
</script>

<template>
  <UiPanel title="坝体有限元" icon="voxel" note="模拟数据" @close="$emit('close')">
    <template #head>
      <span v-if="fe.loading" class="ui-tag ui-tag--amber">加载中</span>
      <span v-else-if="fe.shown" class="ui-tag ui-tag--live">显示中</span>
    </template>

    <div class="ui-section">
      <div class="ui-row">
        <span class="ui-row__label">坝体显示</span>
        <UiSegmented
          label="坝体显示模式"
          :model-value="fe.mode"
          :options="MODES"
          data-action="damfe-mode"
          @update:model-value="(value) => actions.setDamFeMode(value)"
        />
      </div>

      <div class="ui-row">
        <span class="ui-row__label">数据来源</span>
        <UiSegmented
          label="有限元数据"
          :model-value="fe.dataset"
          :options="DATASETS"
          data-action="damfe-dataset"
          @update:model-value="(value) => actions.setDamFeDataset(value)"
        />
      </div>

      <div v-if="fe.loading" class="ui-note ui-fe__loading" role="status" aria-live="polite">
        <i class="ui-fe-spinner" />
        <span>
          正在加载{{ datasetLabel }}数据{{ fe.stage ? `：${fe.stage}` : '…' }} {{ percent }}%
        </span>
      </div>

      <div v-if="fe.error" class="ui-note ui-note--red" role="alert">
        <UiIcon name="warn" :size="16" />
        <div class="ui-fe__error">
          <strong>{{ datasetLabel }}数据加载失败</strong>
          <span>{{ fe.error }}</span>
          <span class="ui-fe__error-hint">请确认 {{ dataDir }} 下的数据文件完整，然后重试。</span>
        </div>
      </div>
      <div v-if="fe.error" class="ui-btn-row">
        <button type="button" class="ui-btn ui-btn--primary ui-btn--block" data-action="damfe-retry" @click="actions.retryDamFe()">
          <UiIcon name="reset" :size="16" />重试加载
        </button>
      </div>

      <p v-if="!fe.shown && !fe.loading && !fe.error" class="ui-fe__hint">
        {{ dataHint }}
      </p>
    </div>

    <template v-if="loaded">
      <div class="ui-section">
        <h3 class="ui-section__title">显示内容 <em>演示数据</em></h3>
        <UiSegmented
          label="体素显示内容"
          :model-value="fe.view"
          :options="VIEWS"
          data-action="damfe-view"
          @update:model-value="(value) => actions.setDamFeView(value)"
        />

        <div v-if="fe.view === 'stress' || fe.view === 'wireframe'" class="ui-fe__ramp">
          <div class="ui-fe__ramp-bar" :style="rampStyle" role="img" :aria-label="`von Mises 应力色标 ${stressRangeText}`" />
          <div class="ui-fe__ramp-labels">
            <span v-for="item in fe.stressLegend" :key="item.label">{{ item.label }}</span>
          </div>
          <p class="ui-fe__ramp-note">von Mises 等效应力（MPa），按单元着色；低应力偏蓝、高应力偏红。</p>
        </div>

        <p v-if="fe.view === 'wireframe'" class="ui-fe__wire-note">
          {{ wireNote }}
        </p>

        <div class="ui-stats">
          <UiStat :label="voxelLabel" :value="whole(fe.cellCount)" unit="个" />
          <UiStat label="节点" :value="whole(fe.nodeCount)" unit="个" />
          <UiStat label="单元尺寸" :value="whole(fe.voxelSizeM)" unit="m" />
          <UiStat label="最大位移" :value="fixed(fe.maxDisplacementM * 100, 2)" unit="cm" />
          <UiStat label="应力范围" :value="fixed(fe.stressMinMPa, 3)" :unit="`– ${fixed(fe.stressMaxMPa, 2)} MPa`" />
        </div>
      </div>

      <div class="ui-section">
        <h3 class="ui-section__title">时间序列 <em>应力与水位联动 · 模拟演示</em></h3>
        <UiSwitch
          :model-value="fe.timeSeries"
          :disabled="!tsSupported"
          :hint="
            tsSupported
              ? '合成演示数据：应力云图随 24 个时间步变化，库区水面按模拟水位从死水位升至正常蓄水位联动'
              : '仅 2m 实体支持时间序列（1m 表面壳没有时间序列数据）'
          "
          data-action="damfe-ts"
          @update:model-value="(value) => actions.setDamFeTimeSeries(value)"
        >
          时间序列动画
        </UiSwitch>

        <template v-if="tsSupported">
          <div v-if="fe.timeSeriesLoading" class="ui-note ui-fe__loading" role="status" aria-live="polite">
            <i class="ui-fe-spinner" />
            <span>正在加载时间序列数据 {{ tsPercent }}%</span>
          </div>
          <div v-if="fe.timeSeriesError" class="ui-note ui-note--red" role="alert">
            <UiIcon name="warn" :size="16" />
            <div class="ui-fe__error">
              <strong>时间序列数据加载失败</strong>
              <span>{{ fe.timeSeriesError }}</span>
              <span class="ui-fe__error-hint">
                请确认 public/models/dam_fe_solid_2m/dam_stress_ts_2m.bin 数据文件完整，然后重试。
              </span>
            </div>
          </div>
          <div v-if="fe.timeSeriesError" class="ui-btn-row">
            <button
              type="button"
              class="ui-btn ui-btn--primary ui-btn--block"
              data-action="damfe-ts-retry"
              @click="actions.retryDamFeTimeSeries()"
            >
              <UiIcon name="reset" :size="16" />重试加载时间序列
            </button>
          </div>

          <p v-if="!fe.timeSeries && !fe.timeSeriesLoading && !fe.timeSeriesError" class="ui-fe__hint">
            开启后按 {{ fe.timeSeriesSteps || 24 }} 个时间步（{{ tsStart || '2026-01-01' }} 至
            {{ tsEnd || '2026-12-12' }}）播放应力云图与库区水面联动，默认每步
            {{ fixed(fe.timeSeriesIntervalMs / 1000, 1) }} 秒；关闭后恢复静态应力与原水面。
          </p>

          <template v-if="fe.timeSeries && tsReady">
            <div class="ui-fe__ts-readout" data-role="damfe-ts-readout">
              <span class="ui-fe__ts-step" data-role="damfe-ts-step">{{ tsStepLabel }}</span>
              <span data-role="damfe-ts-moment">{{ tsDate }} · 水位 {{ fixed(tsWater, 1) }} m</span>
            </div>
            <div class="ui-btn-row">
              <button
                type="button"
                class="ui-btn ui-btn--primary ui-btn--block"
                :data-action="fe.timeSeriesPlaying ? 'damfe-ts-pause' : 'damfe-ts-play'"
                :disabled="!fe.shown"
                @click="fe.timeSeriesPlaying ? actions.pauseDamFeTimeSeries() : actions.playDamFeTimeSeries()"
              >
                <UiIcon :name="fe.timeSeriesPlaying ? 'pause' : 'play'" :size="16" />{{
                  fe.timeSeriesPlaying ? '暂停' : '播放'
                }}
              </button>
              <button type="button" class="ui-btn" data-action="damfe-ts-restart" @click="actions.setDamFeTimeSeriesStep(0)">
                <UiIcon name="reset" :size="16" />回到第 1 步
              </button>
            </div>
            <p v-if="!fe.shown" class="ui-fe__hint">
              当前显示原始模型：时间序列已暂停，水面已恢复原状；切回“体素有限元”后按当前步继续生效。
            </p>
            <div class="ui-field">
              <div class="ui-field__head">
                <span>时间步进度</span>
                <span class="ui-field__value">{{ tsStepLabel }} <small>{{ tsDate }}</small></span>
              </div>
              <UiSlider
                :model-value="tsStepShown"
                :min="0"
                :max="Math.max(0, tsSteps - 1)"
                :step="1"
                label="时间序列进度"
                :value-text="`第 ${tsStepLabel} 步，${tsDate}，模拟水位 ${fixed(tsWater, 1)} 米`"
                data-action="damfe-ts-step"
                @update:model-value="(value) => actions.setDamFeTimeSeriesStep(value)"
              />
              <div class="ui-fe__ts-ends">
                <span>{{ tsStart }}</span>
                <span>{{ tsEnd }}</span>
              </div>
            </div>
            <div class="ui-row">
              <span class="ui-row__label">播放速度</span>
              <UiSegmented
                label="时间序列播放速度"
                :model-value="String(fe.timeSeriesSpeed)"
                :options="TS_SPEEDS"
                data-action="damfe-ts-speed"
                @update:model-value="(value) => actions.setDamFeTimeSeriesSpeed(Number(value))"
              />
            </div>
            <UiSwitch
              :model-value="fe.timeSeriesLoop"
              hint="播到最后一步后自动回到第 1 步"
              data-action="damfe-ts-loop"
              @update:model-value="(value) => actions.setDamFeTimeSeriesLoop(value)"
            >
              循环播放
            </UiSwitch>
            <div class="ui-stats">
              <UiStat label="当前步" :value="tsStepLabel" />
              <UiStat label="模拟水位" :value="fixed(tsWater, 1)" unit="m" />
              <UiStat label="步进间隔" :value="fixed(fe.timeSeriesIntervalMs / fe.timeSeriesSpeed, 0)" unit="ms" />
            </div>
            <p class="ui-fe__ramp-note">
              合成演示数据：单元应力 = 静态 von Mises × 随时间步上升的系数（0.5 → 1.0），色带沿用固定范围；模拟水位
              {{ fixed(tsWaterMin, 1) }} → {{ fixed(tsWaterMax, 1) }} m，同步驱动场景库区水面。
            </p>
          </template>
        </template>
        <p v-else class="ui-fe__cut-note">
          时间序列仅支持 2m 实体：当前{{ datasetLabel }}没有时间序列数据，切换到“2m 实体”后可用。
        </p>
      </div>

      <div class="ui-section">
        <h3 class="ui-section__title">剖切显示 <em>仅 2m 实体</em></h3>
        <UiSwitch
          :model-value="fe.cut"
          :disabled="!cutSupported"
          :hint="cutSupported ? '沿模型局部坐标轴切开实体，切面按单元应力着色' : '剖切仅支持 2m 实体'"
          data-action="damfe-cut"
          @update:model-value="(value) => actions.setDamFeCut(value)"
        >
          剖切
        </UiSwitch>
        <div class="ui-row">
          <span class="ui-row__label">剖切方向</span>
          <UiSegmented
            label="剖切方向"
            :model-value="fe.cutAxis"
            :options="CUT_AXES"
            :disabled="!cutSupported || !fe.cut"
            data-action="damfe-cut-axis"
            @update:model-value="(value) => actions.setDamFeCutAxis(value)"
          />
        </div>
        <div class="ui-field" :class="{ 'ui-field--disabled': !cutSupported || !fe.cut }">
          <div class="ui-field__head">
            <span>剖切位置</span>
            <span class="ui-field__value">
              {{ cutPositionShown }} <small>m（0 – {{ whole(cutExtent) }} m）</small>
            </span>
          </div>
          <UiSlider
            :model-value="fe.cutPositionM"
            :min="0"
            :max="cutExtent"
            :step="1"
            :disabled="!cutSupported || !fe.cut"
            label="剖切位置"
            :value-text="`${cutPositionShown} 米`"
            data-action="damfe-cut-position"
            @update:model-value="(value) => actions.setDamFeCutPosition(value)"
          />
          <div class="ui-fe__cut-side">
            <span>{{ cutSideText }}</span>
            <button
              type="button"
              class="ui-btn ui-fe__cut-flip"
              :disabled="!cutSupported || !fe.cut"
              data-action="damfe-cut-flip"
              @click="actions.flipDamFeCut()"
            >
              <UiIcon name="reset" :size="14" />翻转保留侧
            </button>
          </div>
        </div>
        <p v-if="!cutSupported" class="ui-fe__cut-note">剖切仅支持 2m 实体：当前{{ datasetLabel }}没有内部实体单元，切换到“2m 实体”后可用。</p>
        <p v-else class="ui-fe__cut-note">
          普通体素模式切面为灰色；应力云图/线框模式按单元 von Mises 应力着色（与云图同一色带）；线框模式在切面显示内部 2 m 单元网格。
        </p>
      </div>

      <div class="ui-section">
        <h3 class="ui-section__title">变形显示 <em>单元位移</em></h3>
        <UiSwitch
          :model-value="fe.deform"
          :hint="deformHint"
          data-action="damfe-deform"
          @update:model-value="(value) => actions.setDamFeDeform(value)"
        >
          变形放大
        </UiSwitch>
        <div class="ui-field" :class="{ 'ui-field--disabled': !fe.deform }">
          <div class="ui-field__head">
            <span>放大系数</span>
            <span class="ui-field__value">×{{ whole(fe.deformScale) }} <small>显示最大 {{ fixed(shownMaxDisp, 2) }} m</small></span>
          </div>
          <UiSlider
            :model-value="fe.deformScale"
            :min="0"
            :max="300"
            :step="5"
            :disabled="!fe.deform"
            label="变形放大系数"
            :value-text="`${whole(fe.deformScale)} 倍`"
            data-action="damfe-deform-scale"
            @update:model-value="(value) => actions.setDamFeDeformScale(value)"
          />
        </div>
        <div class="ui-btn-row">
          <button
            type="button"
            class="ui-btn ui-btn--block"
            :disabled="!fe.deform || fe.deformScale === 100"
            @click="actions.setDamFeDeformScale(100)"
          >
            <UiIcon name="reset" :size="16" />还原 ×100
          </button>
        </div>
      </div>
    </template>

    <div class="ui-section">
      <div class="ui-note">
        <UiIcon name="info" :size="16" />
        <span>
          本页位移与应力为演示用合成结果，不是真实有限元求解结果。当前为 {{ datasetLabel }}，
          {{ whole(fe.voxelSizeM) }} m 取整{{ localSizeText }}；变形放大仅用于观察趋势。
        </span>
      </div>
      <button type="button" class="ui-btn" @click="actions.flyToView('dam')">
        <UiIcon name="eye" :size="16" />查看大坝
      </button>
    </div>
  </UiPanel>
</template>

<style>
.ui-fe__loading {
  align-items: center;
}

.ui-fe-spinner {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.2);
  border-top-color: var(--ui-accent);
  animation: ui-fe-spin 0.8s linear infinite;
}

@keyframes ui-fe-spin {
  to {
    transform: rotate(360deg);
  }
}

.ui-fe__error {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-weight: 400;
}

.ui-fe__error-hint {
  color: var(--ui-text-2);
}

.ui-fe__hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--ui-text-3);
}

.ui-fe__ramp {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ui-fe__ramp-bar {
  height: 10px;
  border-radius: 5px;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
}

.ui-fe__ramp-labels {
  display: flex;
  justify-content: space-between;
  gap: 4px;
  font-size: 11px;
  color: var(--ui-text-2);
  white-space: nowrap;
}

.ui-fe__ramp-note {
  margin: 2px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ui-text-3);
}

.ui-fe__wire-note {
  margin: 6px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ui-text-3);
}

.ui-fe__cut-side {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--ui-text-2);
}

.ui-fe__cut-flip {
  min-height: 28px;
  padding: 0 10px;
  font-size: 12px;
}

.ui-fe__cut-note {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ui-text-3);
}

.ui-fe__ts-readout {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--ui-accent-soft);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text);
}

.ui-fe__ts-step {
  font-weight: 600;
  color: var(--ui-accent-strong);
}

.ui-fe__ts-ends {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-3);
}
</style>
