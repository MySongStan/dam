<script lang="ts">
/**
 * The interface's icons, drawn by hand on a 20 px box with a 1.5 px stroke.
 * The markup is fixed text of this file, never anything from outside.
 */
const dot = (x: number, y: number) => `<path d="M${x} ${y}h.01" stroke-width="2"/>`
const CLOUD = 'M6 11a3.2 3.2 0 0 1 .4-6.4 4.2 4.2 0 0 1 8 1.2 2.7 2.7 0 0 1-.4 5.2z'
const SUN =
  '<circle cx="10" cy="10" r="3.2"/><path d="M10 2.6v1.6M10 15.8v1.6M2.6 10h1.6M15.8 10h1.6M4.8 4.8l1.1 1.1M14.1 14.1l1.1 1.1M4.8 15.2l1.1-1.1M14.1 5.9l1.1-1.1"/>'

const ICONS = {
  // Modules
  water:
    '<path d="M10 8V2.8M7.6 5.1 10 2.7l2.4 2.4"/><path d="M2.8 11.6c1.2-1.1 2.4-1.1 3.6 0s2.4 1.1 3.6 0 2.4-1.1 3.6 0 2.4 1.1 3.6 0"/><path d="M2.8 15.6c1.2-1.1 2.4-1.1 3.6 0s2.4 1.1 3.6 0 2.4-1.1 3.6 0 2.4 1.1 3.6 0"/>',
  gate:
    '<path d="M4 17.2V3.4h12v13.8"/><path d="M6.8 3.4h6.4v6.8H6.8z"/><path d="M10 5.4v2.8"/><path d="M6.6 14.4c1.1-.9 2.3-.9 3.4 0s2.3.9 3.4 0"/>',
  routing:
    '<path d="M3 3v14h14"/><path d="M5.6 14.2c2.2-.2 2.4-8.4 4.6-8.4s2.6 6.600 6.2 7"/>',
  downstream:
    '<path d="M3.200 6h13.600M5.600 3.600 3.200 6l2.400 2.400M14.400 3.600 16.800 6l-2.400 2.400"/><path d="M2.800 11.600c1.200-1.100 2.400-1.100 3.600 0s2.400 1.100 3.600 0 2.400-1.100 3.600 0 2.400 1.100 3.600 0"/><path d="M2.800 15.600c1.200-1.100 2.400-1.100 3.600 0s2.400 1.100 3.600 0 2.400-1.100 3.600 0 2.400 1.100 3.600 0"/>',
  tower:
    '<path d="M7 17.200V5h6v12.200"/><path d="M4.400 17.200h11.200M6 5h8M8.600 5V2.800h2.800V5M7 9h6M7 13h6"/>',
  // Bars
  settings:
    '<path d="M3 6h7.600M15.400 6H17M3 14h1.600M9.400 14H17"/><circle cx="13" cy="6" r="2.200"/><circle cx="7" cy="14" r="2.200"/>',
  sun: SUN,
  moon: '<path d="M16.400 11.900A6.900 6.900 0 1 1 8.100 3.600a5.400 5.400 0 0 0 8.300 8.300z"/>',
  close: '<path d="M5.500 5.500l9 9M14.500 5.500l-9 9"/>',
  chevron: '<path d="M5.500 8l4.500 4.500L14.500 8"/>',
  // Actions
  play: '<path d="M7 4.800v10.400l8.200-5.200z" fill="currentColor"/>',
  pause: '<path d="M7.200 5v10M12.800 5v10" stroke-width="2"/>',
  reset: '<path d="M4.600 10a5.400 5.400 0 1 0 1.700-3.900"/><path d="M4.200 3.200v3.300h3.300"/>',
  plus: '<path d="M10 4.800v10.400M4.800 10h10.400"/>',
  minus: '<path d="M4.800 10h10.400"/>',
  layers: '<path d="M10 3.200l7 3.400-7 3.400-7-3.400z"/><path d="M3 10l7 3.400 7-3.400M3 13.400l7 3.400 7-3.400"/>',
  eye: '<path d="M2.400 10s2.800-5 7.600-5 7.600 5 7.600 5-2.800 5-7.600 5-7.600-5-7.600-5z"/><circle cx="10" cy="10" r="2.200"/>',
  warn: `<path d="M10 3.200l7.400 13H2.600z"/><path d="M10 8.200v3.800"/>${dot(10, 14.2)}`,
  info: `<circle cx="10" cy="10" r="7"/><path d="M10 9.400v4.200"/>${dot(10, 6.600)}`,
  dam: '<path d="M7.600 4.400h4.200l4.400 11.800H4.800z"/><path d="M2.400 8.600c.8-.6 1.600-.6 2.400 0M2 12c.7-.6 1.400-.6 2.100 0"/>',
  voxel: '<path d="M10 2.800l6 3.200v8L10 17.200 4 14V6z"/><path d="M4 6l6 3.200L16 6M10 9.200v8"/><path d="M7 4.400v3.200M13 4.400v3.200"/>',
  // Weather
  clear: SUN,
  rain: `<path d="${CLOUD}"/><path d="M6.800 13.800l-.9 2.600M10.200 13.800l-.9 2.600M13.600 13.800l-.9 2.600"/>`,
  snow: `<path d="${CLOUD}"/>${dot(6.4, 14.4)}${dot(10, 14.400)}${dot(13.600, 14.400)}${dot(8.200, 17)}${dot(11.800, 17)}`,
  fog: `<path d="${CLOUD}"/><path d="M4 14h12M6 17h8"/>`,
  wind: '<path d="M3 7.400h8.400a2.200 2.200 0 1 0-2.200-2.200M3 11h11.800a2.300 2.300 0 1 1-2.300 2.300M3 14.600h5.400"/>'
} as const

export type UiIconName = keyof typeof ICONS

export function hasIcon(name: string): name is UiIconName {
  return Object.prototype.hasOwnProperty.call(ICONS, name)
}
</script>

<script setup lang="ts">
defineProps<{ name: UiIconName; size?: number }>()
</script>

<template>
  <svg
    class="ui-icon"
    :width="size ?? 20"
    :height="size ?? 20"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
    v-html="ICONS[name]"
  />
</template>
