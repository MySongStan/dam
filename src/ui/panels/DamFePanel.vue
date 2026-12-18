<script setup lang="ts">
import { computed } from 'vue'
import type { DamFeMode, DamFeView, SceneUi } from '../SceneUi'
import { fixed, whole } from '../format'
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
  { id: 'stress', label: '应力云图' }
]

const percent = computed(() => Math.round(fe.value.progress * 100))

const loaded = computed(() => fe.value.cellCount > 0)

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
          @update:model-value="(value) => actions.setDamFeMode(value)"
        />
      </div>

      <div v-if="fe.loading" class="ui-note ui-fe__loading" role="status" aria-live="polite">
        <i class="ui-fe-spinner" />
        <span>正在加载体素有限元数据… {{ percent }}%</span>
      </div>

      <div v-if="fe.error" class="ui-note ui-note--red" role="alert">
        <UiIcon name="warn" :size="16" />
        <div class="ui-fe__error">
          <strong>体素有限元数据加载失败</strong>
          <span>{{ fe.error }}</span>
          <span class="ui-fe__error-hint">请确认 public/models/dam_fe/ 下的数据文件完整，然后重试。</span>
        </div>
      </div>
      <div v-if="fe.error" class="ui-btn-row">
        <button type="button" class="ui-btn ui-btn--primary ui-btn--block" data-action="damfe-retry" @click="actions.retryDamFe()">
          <UiIcon name="reset" :size="16" />重试加载
        </button>
      </div>

      <p v-if="!fe.shown && !fe.loading && !fe.error" class="ui-fe__hint">
        切换到“体素有限元”后读取 1 m 体素数据（约 26 MB），并隐藏原始大坝模型。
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

        <div v-if="fe.view === 'stress'" class="ui-fe__ramp">
          <div class="ui-fe__ramp-bar" :style="rampStyle" role="img" :aria-label="`von Mises 应力色标 ${stressRangeText}`" />
          <div class="ui-fe__ramp-labels">
            <span v-for="item in fe.stressLegend" :key="item.label">{{ item.label }}</span>
          </div>
          <p class="ui-fe__ramp-note">von Mises 等效应力（MPa），按单元着色；低应力偏蓝、高应力偏红。</p>
        </div>

        <div class="ui-stats">
          <UiStat label="体素单元" :value="whole(fe.cellCount)" unit="个" />
          <UiStat label="体素尺寸" value="1" unit="m" />
          <UiStat label="最大位移" :value="fixed(fe.maxDisplacementM * 100, 2)" unit="cm" />
          <UiStat label="应力范围" :value="fixed(fe.stressMinMPa, 3)" :unit="`– ${fixed(fe.stressMaxMPa, 2)} MPa`" />
        </div>
      </div>

      <div class="ui-section">
        <h3 class="ui-section__title">变形显示 <em>节点位移平均</em></h3>
        <UiSwitch
          :model-value="fe.deform"
          hint="按每个单元 8 个节点的平均位移移动体素，关闭即复位"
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
          本页位移与应力为演示用合成结果，不是真实有限元求解结果。体素按 1 m 取整（局部 658×541×120 m），
          与原模型最多相差约 0.9 m；变形放大仅用于观察趋势。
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
</style>
