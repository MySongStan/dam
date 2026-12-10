# 米市水库 WebGPU 场景

米市水库的三维演示。Vue 3 + Three.js WebGPU，包含大坝与地形模型、水库水面、植被、道路高亮和进水塔分层。

浏览器需要支持 WebGPU（当前的 Chrome 或 Edge）。

## 启动

需要 Node.js 18 或更高版本。

```bash
npm install
npm run dev
```

安装完成后打开终端里给出的本地地址。首次进入会加载模型并飞入预设视角，场景面板在画面左侧。

生产构建：

```bash
npm run build
npm run preview
```

## 依赖说明

`@dgreenheck/ez-tree` 使用仓库内的安装包 `vendor/dgreenheck-ez-tree-1.4.4.tgz`，不依赖仓库外的路径。植被的树形和季节变色都走这个包。

场景参数在 `public/sceneConfig/sceneConfig.json`。改相机、水面、光照后可从界面导出再放回该文件。

## 可选数据工具

这些工具不参与页面启动，产物默认放在仓库外的数据目录。

- 地形 3D Tiles：`npm run build:terrain-tiles`，说明见 `tools/terrain-3dtiles/README.md`
- 正射影像金字塔：`npm run ortho-pyramid`，说明见 `tools/ortho-pyramid/README.md`
