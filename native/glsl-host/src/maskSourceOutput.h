#pragma once
// @maskSource 的 SmartFX 输出范围（纯逻辑，供 smartRender.cpp 与原生单测共用）。
//
// 普通 shader 的输出范围取检出输入的范围。@maskSource 的 alpha 不由输入 alpha
// 收口决定，AE 交给效果的输入仍可能只是 alpha 外接框：此时输出必须声明为整张
// 图层画面，超出检出范围的像素由 shader 给出，并通过 RETURNS_EXTRA_PIXELS 告知 AE。
namespace host {

struct LayerOutputRect {
    int left = 0;
    int top = 0;
    int right = 0;
    int bottom = 0;
};

// 返回 true 时把 out 写为整层画面矩形（左上原点、右下开区间）。
// 只在 1:1 采样、输入检出非空、AE 本次请求覆盖整层时允许扩：
//   · 局部 ROI / 分块请求的输入只有画面一块，补不出整层的 iChannel0/iHistory；
//   · 非 1:1 采样时坐标尺度不同，无法由图层全分辨率尺寸直接推出输出矩形。
// 其余情况返回 false，且不修改 out（调用方沿用检出范围）。
inline bool maskSourceFullLayerRect(bool maskSourced, bool oneToOne, bool gotNonEmpty,
                                    int frameW, int frameH,
                                    const LayerOutputRect& requested,
                                    LayerOutputRect* out) {
    if (!maskSourced || !oneToOne || !gotNonEmpty || !out ||
        frameW <= 0 || frameH <= 0) {
        return false;
    }
    if (requested.left > 0 || requested.top > 0 ||
        requested.right < frameW || requested.bottom < frameH) {
        return false;
    }
    out->left = 0;
    out->top = 0;
    out->right = frameW;
    out->bottom = frameH;
    return true;
}

} // namespace host
