# 黑胶播放器物理参数

来源：GitHub DE105/SmartisanMusic-Revived（反编译自 Smartisan OS 原版音乐 App）

---

## 唱片旋转

| 参数 | 值 |
|------|-----|
| 完整一圈 | **15.5 秒**（15500ms） |
| 划碟模式一圈 | **1.8 秒**（1800ms） |

```
PlaybackDiscCycleDurationMs = 15_500f
ScratchCycleDurationMs     = 1_800f
DiscRotationDegrees        = 360f
```

---

## 唱针角度

| 状态 | 角度 |
|------|------|
| 停止 / 归位 | **0°** |
| 播放起始（落针到黑胶边缘） | **12°** |
| 播放最深（歌曲结束位置） | **34.3°** |
| 扫掠范围 | **22.3°** |

```
NeedleRestRotationDegrees      = 0f
NeedlePlaybackStartRotationDegrees = 12f
NeedlePlaybackSweepDegrees         = 22.3f
NeedlePlaybackEndRotationDegrees   = 34.3f   // 12 + 22.3
```

唱针角度与歌曲进度的关系（线性）：
```
angle = 12° + progress × 22.3°
```

---

## 唱针动画时长

| 动画 | 时长 | 插值器 |
|------|------|--------|
| 落针（归位→播放位置） | **220ms** | FastOutSlowIn |
| 抬起（手指拖拽唱针） | **125ms** | FastOutSlowIn |
| 放下（松手回弹） | **250ms** | FastOutSlowIn |
| 抬起后保持时间 | **250ms** | — |

```
NeedleLiftHoldAfterReleaseMs = 250L
```

---

## 入场动画

| 参数 | 值 |
|------|-----|
| 总入场时长 | **980ms** |
| 黑胶转盘入场时长 | **300ms** |

```
PlaybackEntranceTotalDurationMillis     = 980
PlaybackTurntableEntranceDurationMillis = 300
```

入场缓动函数：
```js
// 三次方 ease-out
function entranceEasing(t) {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}
// 等价于 CSS: cubic-bezier(0.215, 0.61, 0.355, 1.0)，也可直接使用 ease-out
```

总入场计时器使用 **LinearEasing**（匀速）。

---

## 动画插值器（CSS 对照）

| 用途 | 原版 | CSS cubic-bezier |
|------|------|-----------------|
| 落针 / 抬起 | `tween()` → FastOutSlowIn | `cubic-bezier(0.4, 0.0, 0.2, 1.0)` |
| 转盘入场 | `1 - (1-t)³` 三次方 ease-out | `cubic-bezier(0.215, 0.61, 0.355, 1.0)` 或 `ease-out` |
| 总入场计时 | `LinearEasing` | `cubic-bezier(0, 0, 1, 1)` 或 `linear` |

---

## 尺寸比例

| 参数 | 值 |
|------|-----|
| 转盘基准宽度 | **360dp** |
| 转盘高度（360dp 下） | **356.5938dp** |
| 唱片封面直径比 | **405/1080**（占转盘宽度的 37.5%） |
| 转盘轴心直径比 | **62/1080** |
| 唱针 pivot 坐标 | `(48dp, 28dp)`（相对于唱针容器左上角） |
| 唱针容器尺寸（base） | `73.3 × 310` dp |
