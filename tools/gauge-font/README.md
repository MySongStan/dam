# 水位标尺字体

`public/fonts/NotoSansSC-Gauge.woff` 是思源黑体（Noto Sans SC Medium，SIL OFL 1.1，许可证见 `public/fonts/OFL-NotoSansSC.txt`）的子集，只含 `chars.txt` 里的字符，约 18 KB。

水位标尺的三维文字只能显示子集里有的字。在 `sceneConfig.json` 的 `waterGauge.levels` 里改水位名称时，如果用到新字，先把字加进 `chars.txt`，再重新生成子集：

```bash
pip install fonttools
pyftsubset NotoSansSC-Medium.ttf --text-file=tools/gauge-font/chars.txt --flavor=woff --layout-features='*' --output-file=public/fonts/NotoSansSC-Gauge.woff
```

`NotoSansSC-Medium.ttf` 可从 Google Fonts 或 npm 包 `@expo-google-fonts/noto-sans-sc` 获取。
