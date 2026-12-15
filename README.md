# 国模前端视觉与交互同题评测（guomo-frontend-bench）

同一份提示词、同一套 Harness（MiniMax Code）、**单轮直出不追问、不手改代码**，横向评测主流国产大模型在 **3D 建模、网页设计、代码动画、3D 游戏** 四个方向的真实前端产出。

作品入口为单文件 HTML。在仓库根目录启动静态服务即可按期浏览。

## 仓库结构

```
.
├── index.html                  # 作品索引页（本地起静态服务即可一键查看两期成品）
├── benchmark/
│   ├── prompts.md              # 10 道完整评测题提示词原文
│   ├── rubric.md               # 评分卡 v1（总则、通用封顶、每题 ★ 必做项与打分档位）
│   └── questions.json          # 机读题库与六维权重配置
├── results/                    # EP01、EP02 的分项成绩、加权分与雷达数据
├── video-template/             # 出片台、渲染器和节目预设
├── tools/                      # 源码还原与 Git 暂存区检查
└── submissions/
    ├── ep01/                   # 第一期五题，各三份作品
    ├── ep02/                   # 第二期五题，各三份作品
    └── unscored/03-origami/    # 三份未计分的千纸鹤
```

## 第 02 期

[在线体验第二期作品合集](https://guomo-arena-ep2.space.mcode.cn)

| 题目 | DeepSeek-Flash-1214 | MiniMax-M4 | kimi-k3.1-pro |
|---|---:|---:|---:|
| [雨夜赛博朋克拉面摊](submissions/ep02/02-cyber-ramen-rain) | 8.1 | 8.4 | 6.2 |
| [桌面机械弹珠轨道](submissions/ep02/10-marble-run) | 8.5 | 8.7 | 6.6 |
| [武夷正山小种红茶](submissions/ep02/05-tea) | 8.1 | 8.4 | 6.5 |
| [蜘蛛捕食](submissions/ep02/08-spider) | 7.5 | 8.8 | 6.2 |
| [《春岚》文字 PV](submissions/ep02/06-pv) | 7.7 | 8.1 | 5.9 |
| **五题均分** | 8.0 | 8.5 | 6.3 |

[完整分项与六维雷达](results/ep02-scores.json) · [视频模板](video-template/) · [未计分的千纸鹤](submissions/unscored/03-origami/)

## 第 01 期参评模型与总览

- **测试条件**：Harness 为 MiniMax Code；全部采用单轮生成，不修改生成产物。
- **参评模型**：`MiniMax-M4`、`DeepSeek V4.1`、`Kimi K3.1`

### 五题加权得分（满分 10）

| # | 模块 | 题目 | MiniMax-M4 | DeepSeek V4.1 | Kimi K3.1 | 源码目录 |
|---|---|---|---:|---:|---:|---|
| 01 | 3D 建模 | 漂浮的魔法森林小屋 | **8.6** | 7.2 | 6.9 | [01-magic-forest-voxel](submissions/ep01/01-magic-forest-voxel) |
| 02 | 3D 建模 | 雨夜赛博朋克拉面摊 | **8.4** | 7.4 | 6.2 | [02-cyber-ramen-rain](submissions/ep01/02-cyber-ramen-rain) |
| 04 | 网页设计 | 古今陶瓷艺术宣传页 | **8.6** | 7.2 | 7.0 | [04-ceramic-history-web](submissions/ep01/04-ceramic-history-web) |
| 07 | 代码动画 | 华强买瓜 | **8.3** | 7.1 | 6.2 | [07-huaqiang-watermelon](submissions/ep01/07-huaqiang-watermelon) |
| 09 | 游戏设计 | 第一人称马里奥 | **8.5** | 7.0 | 6.4 | [09-fps-mario](submissions/ep01/09-fps-mario) |
| — | **5 题均分** | — | **8.5** | **7.2** | **6.5** | — |

### 六维雷达均分

| 维度 | MiniMax-M4 | DeepSeek V4.1 | Kimi K3.1 |
|---|---:|---:|---:|
| D1 空间理解 | **8.7** | 7.3 | 6.1 |
| D2 视觉审美 | **8.6** | 7.0 | 6.6 |
| D3 编导分镜 | **8.6** | 6.8 | 5.7 |
| D4 音效设计 | **8.1** | 7.5 | 6.0 |
| D5 用户交互 | **8.4** | 7.0 | 7.2 |
| D6 工程性能 | **8.1** | 7.8 | 6.9 |

完整 60 项维度分见 [results/ep01-scores.json](results/ep01-scores.json)，评分细则见 [benchmark/rubric.md](benchmark/rubric.md)。

## 全部 10 道题库

完整提示词见 [benchmark/prompts.md](benchmark/prompts.md)：

1. **体素建模**：漂浮的魔法森林小屋（第 01 期）
2. **场景建模**：雨夜赛博朋克拉面摊（第 01、02 期）
3. **立体折纸**：千纸鹤（未计分归档）
4. **网页设计**：古今陶瓷艺术宣传页（第 01 期）
5. **网页设计**：武夷正山小种红茶宣传页（第 02 期）
6. **代码视频**：《春岚》文字 PV（第 02 期）
7. **代码动画**：华强买瓜（第 01 期）
8. **游戏设计**：蜘蛛捕食（第 02 期）
9. **游戏设计**：第一人称马里奥（第 01 期）
10. **3D 建模**：桌面机械弹珠轨道（第 02 期新增）

## 本地预览所有作品

部分作品使用 ES Module 引入 `three.js`，建议在仓库根目录起一个静态服务后访问 `index.html`：

```bash
python3 -m http.server 8080
# 浏览器打开 http://127.0.0.1:8080/
```

### 《春岚》源码与音频

在三个 PV 入口旁放入同版的 `春嵐.flac` 与 `春嵐.lrc`，再通过本地静态服务播放。为便于源码审阅，M4 和 Kimi 的归档版把内嵌 FLAC 移到了外部文件。以下命令使用自备的录音还原原始 HTML，并逐份校验 SHA-256。还原结果保存在本机的 `restore-output/`。

```bash
python3 tools/restore_pv.py 春嵐.flac
```

提交前可运行 `python3 tools/check_index.py` 检查 Git 暂存区中的本机路径、常见凭据和运行产物。
