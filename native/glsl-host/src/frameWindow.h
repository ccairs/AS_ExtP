#pragma once
// frameWindow.h —— 渲染窗口：把渲染坐标基准对齐到「图层画面」（纯逻辑，可单测）
//
// 渲染基准恒为图层画面：uv 0~1 = 完整画面（契约口径），uResolution/uAspect 取画面尺寸。
// AE 下发的 buffer 未必等于画面：
//   · buffer 比画面大 —— 前序效果要扩边余量，origin 为负（画面完整落在 buffer 内）；
//   · buffer 只覆盖画面的一块 —— 查看器 ROI / 脏矩形 / 分块请求，origin 非负且
//     buffer 小于画面。
// 两种情形都由本结构换算：窗口 = buffer ∩ 画面，给出
//   · 窗口在 buffer 内的位置（offsetX/offsetY + width/height）：上传时从 buffer 取这块、
//     回写时往 buffer 的这块写；
//   · 窗口在画面内的位置（texX/texY，左上原点）：上传时放到渲染目标的这个位置，回写时
//     从渲染目标取出这块。
// 输入与输出各自的 world 尺寸/origin 可能不同，故两侧各算一次，共用 renderW/renderH。
// 画面口径不可信时（非 1:1 采样、图层尺寸无效）退回整块 buffer 作渲染基准。
namespace host {

struct FrameWindow {
    int offsetX = 0;      // 窗口左边缘在 buffer 内的列号
    int offsetY = 0;      // 窗口上边缘在 buffer 内的行号
    int width = 0;        // 窗口宽
    int height = 0;       // 窗口高
    bool cropped = false; // true = 窗口只是 buffer 的一部分，窗口外的 buffer 余量不参与
    int renderW = 0;      // 渲染目标宽（画面口径 = 图层宽；回退口径 = buffer 宽）
    int renderH = 0;      // 渲染目标高
    int texX = 0;         // 窗口左边缘在渲染目标内的列号（左上原点）
    int texY = 0;         // 窗口上边缘在渲染目标内的行号
    bool frameAligned = false;  // true = 渲染基准是图层画面；false = 回退整块 buffer
};

// bufOriginX/Y：PF_LayerDef.origin_x/origin_y——buffer 左上角在图层坐标系的像素位置
//               （画面左上角恒为图层坐标 0,0）。AE SDK 注明该字段只在 SmartFX 检出时
//               填写（AE_Effect.h「origin of buffer in layer coords; smart effect
//               checkouts only」），其余路径不填。
// bufW/H：      buffer 尺寸（= PF_LayerDef.width/height）
// layerW/H：    图层完整分辨率尺寸（PF_InData.width/height）
// oneToOne：    采样比 1:1（两轴 downsample 的 num == den）。非 1:1 时 origin 与画面
//               尺寸分属不同采样尺度，换算不可靠，一律回退整块 buffer。
// 回退整块 buffer（frameAligned = false）的情形：非 1:1；尺寸非正；buffer 与画面无交集。
inline FrameWindow frameWindowOf(int bufOriginX, int bufOriginY,
                                 int bufW, int bufH,
                                 int layerW, int layerH,
                                 bool oneToOne) {
    const int w0 = bufW > 0 ? bufW : 0;
    const int h0 = bufH > 0 ? bufH : 0;
    const FrameWindow whole{0, 0, w0, h0, false, w0, h0, 0, 0, false};
    if (!oneToOne || w0 <= 0 || h0 <= 0 || layerW <= 0 || layerH <= 0) return whole;
    const int left = bufOriginX > 0 ? bufOriginX : 0;
    const int top = bufOriginY > 0 ? bufOriginY : 0;
    const int right = (bufOriginX + w0 < layerW) ? bufOriginX + w0 : layerW;
    const int bottom = (bufOriginY + h0 < layerH) ? bufOriginY + h0 : layerH;
    const int w = right - left;
    const int h = bottom - top;
    if (w <= 0 || h <= 0) return whole;
    return FrameWindow{left - bufOriginX, top - bufOriginY, w, h,
                       (w != w0 || h != h0),
                       layerW, layerH, left, top, true};
}

} // namespace host
