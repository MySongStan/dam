# 地形 3D Tiles 处理工具

把 **DEM + 正射 TIFF** 处理成可复用的 **3D Tiles（GLB 四叉树 + tileset.json）**，坐标系与米市水库现有 GLB 对齐。

## 依赖

- Node.js 18+
- 本仓库已有的 `@gltf-transform/*`（用于写 GLB）
- **GDAL**（`gdalwarp` / `gdal_translate` / `gdalinfo`）
  - 推荐安装 [OSGeo4W](https://trac.osgeo.org/osgeo4w/) 或 QGIS
  - 将 `bin` 加入 PATH，或设置环境变量 `GDAL_BIN` 指向 bin 目录

## 默认地理约定

| 项 | 值 |
|----|-----|
| CRS | `EPSG:4543` |
| 原点 | `(550600.36875, 3114511.844140625)`（坝区模型原点，不随大图居中） |
| 范围 | 默认 **全幅源影像**（L17 ≈ 27×19 km）；可用 `boundsMode:"model"` 裁到小盒子 |
| 轴向 | `+X` 东，`+Y` 上，`+Z` 北（可用 config 改） |

瓦片顶点 = 4543 坐标减去原点 → 本地 ENU，与现有大坝 / `ZS_*` GLB 一致。大地形向四周展开，原点仍在坝区。

## 快速开始

```bash
# 在 demo 仓库根目录
yarn build:terrain-tiles -- init
yarn build:terrain-tiles -- check

# 一条龙（需已装 GDAL；全幅耗时长、产物大）
yarn build:terrain-tiles -- all ^
  --ortho "E:/2026/米市水库/米市大地图/Rectangle-23161_大图：拼接/L17.tif" ^
  --dem "E:/2026/米市水库/米市大地图/DEM.tif"
```

分步：

```bash
yarn build:terrain-tiles -- warp --ortho <影像.tif> --dem <dem.tif>
yarn build:terrain-tiles -- tiles
```

## 命令

| 命令 | 作用 |
|------|------|
| `init` | 写出 `config.json`（可改原点、级数、分辨率） |
| `check` | 检查 GDAL、输入文件、配置 |
| `warp` | 源 TIFF → `EPSG:4543`；默认全幅，生成 `ortho_4543.tif` / `dem_4543.tif` + `warp_meta.json` |
| `tiles` | 四叉树切块：每块 DEM 网格 + 正射 → `.glb`，并写 `tileset.json` |
| `all` | `warp` + `tiles` |

## 输出

```text
terrain_3dtiles/            # tilesetDir
  tileset.json
  0/0/0.glb
  1/0/0.glb ...
  ...
terrain_build/              # workDir 中间结果
  ortho_4543.tif
  dem_4543.tif
  warp_meta.json            # 精确 4543 bounds + maxDepth 建议
```

开发时 Vite 把 `/tiles/terrain` 映射到 `../米市大地图/terrain_3dtiles`。

`tileset.json` 的 `asset.extras` 带上 `crs / origin / bounds / axis`，便于运行时接入。

## 常用配置（config.json）

- `warp.boundsMode`：`"source"`（全幅，默认）或 `"model"`（裁到 `bounds`）
- `warp.cropToBounds`：与上等价的布尔开关（`false` = 全幅）
- `tiles.maxDepth`：四叉树深度。全幅 L17 时按  
  `leafEdge ≈ orthoResolution * textureSize ≈ 1.194×1024 ≈ 1223 m`，  
  `ceil(log2(长边/leafEdge)) → 5`，使叶子地面分辨率 ≤ 源影像 (~1.19 m/px)
- `tiles.gridSize`：每块 DEM 网格边顶点数（默认 33）
- `tiles.textureSize`：每块正射边长（默认 1024；勿大幅上采样）
- `tiles.rootGeometricError` / `errorFactor`：LOD 误差
- `padMeters`：仅 `boundsMode:"model"` 时外扩；全幅模式为 0
- `origin`：**保持模型原点**，只扩大 bounds
- `axis.north`：若与现网南北相反，改为 `"-Z"`

## 后续扩展（预留）

- 叶子级 KTX2 / meshopt 压缩（可接现有 `gltfpack` / `gltf-transform etc1s`）
- 按 zoom 变化 DEM 密度（几何 LOD）
- 运行时用 `3d-tiles-renderer` 或自研子集加载 `tileset.json`
