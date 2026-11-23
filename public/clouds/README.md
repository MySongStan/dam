# Cloud textures

- `shape.bin`, `shape_detail.bin`, `local_weather.png`, `turbulence.png`

These assets are from [`@takram/three-clouds`](https://github.com/takram-design-engineering/three-geospatial/tree/main/packages/clouds) (MIT License), used here as the source textures for the WebGPU/TSL volumetric cloud approximation.

`shape.bin`: 128³ 8-bit Perlin-Worley cloud shape.
`shape_detail.bin`: 32³ 8-bit cloud detail.
`local_weather.png`: weather/coverage map.
`turbulence.png`: turbulence/displacement map (not loaded by `VolumeCloudLayer.ts` at the moment).
