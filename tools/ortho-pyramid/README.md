# Ortho Pyramid（正射影像金字塔）

把工程坐标系（EPSG:4543）下的正射 TIFF 切成 Deep Zoom 式瓦片树，供 WebGPU 场景 **影像金字塔贴地**（铺在现有 WXYX 网格上，不是 DEM 换网格）。

## 产出

```
../米市大地图/ortho_pyramid/
  placement.json
  L0/0_0.jpg
  L1/...
```

`placement.json` 与运行时 `OrthoPlacement` 对齐；瓦片 `y=0` 为北。

## 命令

```bash
# 查看源 TIFF 与建议 maxLevel
npm run ortho-pyramid -- info

# 先切粗级便于冒烟（约数分钟级）
npm run ortho-pyramid -- build --max-level 4

# 全级（源约 22k×16k → maxLevel≈7，耗时更长）
npm run ortho-pyramid -- build
```

默认输入：`../米市大地图/terrain_build/ortho_4543.tif`  
需要本机 GDAL（与 `tools/terrain-3dtiles` 相同探测路径）。

开发服务器通过 Vite 把该目录挂到 `/ortho/pyramid`。
