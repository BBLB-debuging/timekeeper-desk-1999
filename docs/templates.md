# 准备本机识别模板

执行器使用 M9A 的既有识别资源，另有 26 张本项目的局部界面模板。自定义模板用于辨认免费次数、关卡、奖励和战斗倍率。游戏画面属于相应权利人，仓库提供裁切程序、尺寸与识别区域。请在本机准备用于个人测试且有权使用的模板或截图。

## 从已有安装导入

在仓库根目录运行以下命令。将示例中的目录替换为自己的旧执行器下的 `mumu-resources/image`，Python 环境需安装 Pillow。

```powershell
python scripts/prepare-templates.py import "D:/Timekeeper/mumu-resources/image"
python scripts/prepare-templates.py check
```

程序逐张读取清单内的 PNG，校验后写入 `office/dist/mumu-resources/image`，剥离图像元数据。再次导入相同内容会复用已有文件。替换已有模板需显式加 `--replace`。原版 M9A 自带的图像目录与这里的清单不同。

## 从自己的游戏截图生成

用图片编辑器打开仅含游戏内容的 16:9 截图，去掉模拟器边框。`crop` 命令将截图统一到 1280 × 720，原点在左上。星标图集使用下节的独立坐标系。倍率图标导出为灰度，其余导出为 RGB。把原图和星标清单放在仓库外的本机目录。只选用包含表中目标状态的截图。

```powershell
python scripts/prepare-templates.py crop analysis07 "D:/GameFrames/analysis.png"
python scripts/prepare-templates.py crop battle-speed-single "D:/GameFrames/single.png" --at 1025 30
python scripts/prepare-templates.py crop focus-collected "D:/GameFrames/rewards.png" --at 612 280 --mask "D:/GameFrames/checkmark-mask.png"
```

下面是 26 张模板的取样说明。表中给出坐标的模板可直接裁切，须留意版本、布局和亮暗状态。如默认位置与当前画面不符，可在编辑器中查看裁切框左上像素，通过 `--at X Y` 指定。可移动按钮的位置以当时画面为准。表中“搜索区”表示运行时寻找目标的位置范围，其格式为左、上、宽、高。

| 模板名 | 宽 × 高 | 画面与取样位置 |
| --- | --- | --- |
| analysis07 | 82 × 44 | 意志解析 07 详情页的关卡标识，左上 (1073, 78) |
| analysis07-result | 293 × 74 | 意志解析 VII 胜利页，截取 PA/7 与关名整行，搜索区 (680, 220, 324, 103) |
| free-counter | 115 × 22 | 意志解析详情右上“深度解析次数”标签，左上 (1071, 24) |
| free-one | 32 × 22 | 还有一次免费次数时，单独截取橙色数字 1 及其装饰，搜索区 (1196, 20, 40, 30) |
| ticket | 34 × 37 | 免费挑战按钮的门票图标，左上 (890, 591) |
| stamina-cost | 22 × 18 | 免费次数已用尽时，行动按钮的活性图标，左上 (890, 597) |
| jukebox-home | 42 × 36 | 主界面吼吼点唱机入口，左上 (182, 50) |
| focus-collected | 35 × 35 | 奖励轨道上已领取的圆形勾选标记。将裁切框内的勾和外圈设为保留区，用黑白遮罩去除背景，位置随奖励格变化 |
| chapter-festival-wheel | 65 × 64 | 登录活动的轮盘引导中心，左上 (593, 323) |
| chapter-library-x | 39 × 40 | 对应版本资料库活动弹窗的关闭按钮，左上 (1129, 66) |
| battle-speed-round | 34 × 24 | 战斗回合 HUD，左上 (33, 38) |
| battle-speed-enemy | 73 × 22 | HUD 中的敌方状态标签，左上 (33, 74) |
| battle-speed-pause | 18 × 28 | HUD 右上角暂停键，左上 (1235, 29) |
| battle-speed-rules | 119 × 45 | 战斗规则弹窗页标题，左上 (584, 207)，用于区分弹窗与可操作战斗 |
| battle-speed-single | 35 × 25 | 一倍速战斗按钮；左上为 (按钮中心 x − 17, 30)，中心 x 可为 974、1042、1109 或 1176 |
| battle-speed-double | 35 × 25 | 二倍速战斗按钮；按当时按钮中心定位，算法同上 |
| limbo-auto-idle | 28 × 27 | 深眠战斗中尚未启动自动战斗的循环箭头，左上 (1096, 28) |
| limbo-first-reward | 58 × 29 | 深眠总览中第一星球的奖励标记，左上 (92, 417) |
| limbo-last-reward | 57 × 30 | 深眠总览中第七星球的奖励标记，左上 (849, 432) |
| limbo-one-lower-marker | 47 × 67 | 第一星球关卡页的下半关卡标识，左上 (393, 382) |
| limbo-planet-one | 201 × 34 | 总览左端，第一星球的标题，左上 (78, 161) |
| limbo-planet-seven | 211 × 37 | 总览右端，第七星球的标题，左上 (834, 175) |
| limbo-reset-one-label | 83 × 27 | 第一星球重置确认弹窗中的目标名称，左上 (698, 303) |
| limbo-reset-one-prompt | 708 × 29 | 同一弹窗中整行重置提示，左上 (283, 302) |
| story-reward-book | 44 × 43 | 活动地图右上奖励记录册，左上 (1130, 136) |
| story-map-stars | 75 × 30 | 故事与探索地图的明暗星标；由两排各五个 15 × 15 色块拼成，参见下节 |

制作 `focus-collected` 的遮罩时，在编辑器中打开对应的 35 × 35 裁切区域，以同尺寸纯黑画布描出应保留的白色勾和圆环。保存为黑白两色的 PNG。工具会把遮罩黑色部分填为 Maa 识别时使用的纯绿色。

## 制作故事地图星标图集

准备能看清已通关金色、两种未通关暗星、已通关橙色与红色星形标记的地图截图。按照运行时代码 `mumu_story.py` 中的 `star_at` 确定所用上下位置。**星标识别使用 1075 × 605 坐标系**。`stars` 命令会按运行时相同的双线性算法将整张游戏图缩放到这个尺寸。请在此尺寸下量出每个星形亮心或暗心的像素坐标。

建立一个 JSON 二维数组。**第一行取下方星标的样本，第二行取上方星标的样本**。每行五个元素依次为金色、暗色第一形态、暗色第二形态、橙色、红色。每个元素的格式为 `["同目录截图文件名.png", 中心X, 中心Y]`。坐标必须实测，工具围绕每个中心裁出 15 × 15 方块。两个暗星样本应覆盖实际地图的不同轮廓。

下面的坐标来自原模板的取样布局。第一张画面中活动地图 18「安乐椅」排在左侧，第一组星已点亮，后两组为暗色。第二张画面中 13-20「命运的一截」已选中，三组星全部点亮。地图横向滚动位置改变时，需要按新位置重测坐标。

```json
[
  [["event-18.png",374,473],["event-18.png",415,473],["event-18.png",456,473],["stage-13-20.png",400,476],["stage-13-20.png",435,476]],
  [["event-18.png",392,462],["event-18.png",433,462],["event-18.png",473,462],["stage-13-20.png",412,470],["stage-13-20.png",448,470]]
]
```

```powershell
python scripts/prepare-templates.py stars "D:/GameFrames/stars.json"
python scripts/prepare-templates.py check
```

`check` 会列出缺失或尺寸、文件格式等异常。通过检查表示 26 张模板可读且基本结构正确。对识别效果的确认需要再用同状态的独立截图做离线回放；不同客户端版本可能更换地图或奖励图标。

## 离线战斗回放

`office/tests/test_battle_speed.py` 使用四张自备的全画面 PNG 放在 `office/tests/fixtures/` 下，分别命名为 `battle-speed-limbo.png`（深眠一倍速）、`battle-speed-limbo-double.png`（同一布局二倍速）、`battle-speed-replay.png`（复现战斗二倍速）和 `battle-speed-rules.png`（战斗规则弹窗）。测试中的点击位置按样例以 x=1042 的深眠布局设计。四张图和本机模板齐备后可运行该回放。缺少样本时单独跳过这一组，保留其余自动化测试。
