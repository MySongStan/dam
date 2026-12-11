import * as THREE from 'three/webgpu'
import { uniform } from 'three/tsl'

/**
 * The state of the sky and the weather that materials read: the water, the
 * leaves and the screen passes all look here, so that rain on the lake, snow
 * on the trees and the moon on the water agree with what falls from the sky.
 * `Weather.ts` and the scene write these once a frame.
 */
export const weatherState = {
  /** Seconds, for anything the weather animates. */
  time: uniform(0),
  /** Rain, 0 none → 1 heavy. */
  rain: uniform(0),
  /** Wind, 0 calm → 1 gale. */
  wind: uniform(0),
  /** Direction the wind blows toward, level, unit length. */
  windDirection: uniform(new THREE.Vector3(0.86, 0, 0.5)),
  /** How wet the ground is, 0..1. */
  wet: uniform(0),
  /** How much snow lies, 0 none → 1 everything that can hold it. */
  snowCover: uniform(0),
  /** How much of the sky the weather hides, 0 clear → 1 a featureless grey. */
  skyMist: uniform(0),
  /** Radiance of that grey sky, before the scene's exposure. */
  skyColor: uniform(new THREE.Color(0, 0, 0)),
  /** 0 by day → 1 in full night. */
  night: uniform(0),
  /** Direction toward the moon, unit length. */
  moonDirection: uniform(new THREE.Vector3(0.25, 0.47, 0.85).normalize()),
  /** Radiance of the moon's light on a surface that faces it. */
  moonLight: uniform(new THREE.Color(0, 0, 0))
}
