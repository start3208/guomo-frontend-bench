# 国模同题视频模板

用一份节目 JSON 安排三家模型的演示视频、同屏点评、分数和六维雷达。模板从仓库的 [机读题库](../benchmark/questions.json) 读取题面和权重。自带字体的许可证在 `app/template/fonts/`。

## 跑通示例

在本目录运行以下命令。需要 Node.js 22 或更新版本、Google Chrome，以及 PATH 中的 FFmpeg 和 ffprobe。Chrome 装在自定义位置时，通过环境变量 `CHROME_PATH` 指定可执行文件。

```bash
npm ci
npm run sample:media
npm start
```

浏览器打开 http://127.0.0.1:5178 后点「载入示例」。示例使用现场生成的测试图，适合检查出片流程。也可以直接用命令行导出三秒预览。

```bash
node app/render.js samples/episode.json --preview --from 0 --to 3
```

## 使用第二期预设

复制 `presets/ep02.json` 为 `episodes/ep02/episode.json`，按其中的 `videos` 字段放入本地素材。预设保留了第二期评分、历史雷达、4K 画面、对比时长和各路原声增益。界面里上传的工作文件存放在 `episodes/`。

- `start` 是各路视频的入点，单位为秒。`scores` 是各题分项，权重和雷达随题型计算。
- `output.pace` 用原时间线上的起点、终点和倍速压缩等待。页面动效和音效使用同一套时间映射。EP02 使用 134 BPM，正式片从 241.8 秒压到 228.9 秒。换节拍时也要重新指定这些区间。
- 音乐使用自行准备的素材。PV 的节目音频片段从原曲 01:14.917 起，片段内第 2 秒对应「落胆」。若直接用主角视频自带的音轨，可删除预设中 PV 的 `audioMix.song` 配置。
- 节目背景音乐可在界面中上传，或在 JSON 中设置 `bgm.mode` 为 `file`，填写相对配置文件的 `bgm.file`、`bpm` 和 `offset`。预设的节拍为 134 BPM。

```bash
node app/render.js episodes/ep02/episode.json --out episodes/ep02/output.mp4
```
