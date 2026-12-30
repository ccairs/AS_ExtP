#pragma once
// aeMasks.h —— 本图层蒙版几何/参数快照（纯数据结构与纯函数，供原生单测直接包含）
//
// 与 aeCamera.h / aeLights.h 同一分工：本头文件不引 AE SDK；AEGP 读取在 aeMasks.cpp。
// queryMaskUniforms 一次读取当前图层自己的 ADBE Mask Parade，产出：
//   · 几何/参数：至多 kMaxMasks 个启用蒙版、每个至多 kMaxMaskVertsPerMask 个顶点
//   · 覆盖度：可选的 mask 合成覆盖度（仅蒙版，不含源素材 alpha / 上游效果）
//
// 顶点与切线为图层像素坐标（左上原点、y 向下，与 uLayerSize 同单位）；
// 切线的 x/y 是相对顶点的入/出切线偏移（AE PF_PathVertex 口径）。
#include <cstddef>
#include <cmath>
#include <vector>

namespace host {

constexpr int kMaxMasks = 4;
constexpr int kMaxMaskVertsPerMask = 32;
constexpr int kMaxMaskVerts = kMaxMasks * kMaxMaskVertsPerMask;

// 与 AE PF_MaskMode 原值一致（供 shader 按原值解释 uMaskMode）。
enum MaskModeValue : int {
    kMaskModeNone = 0,
    kMaskModeAdd = 1,
    kMaskModeSubtract = 2,
    kMaskModeIntersect = 3,
    kMaskModeLighten = 4,
    kMaskModeDarken = 5,
    kMaskModeDifference = 6,
    kMaskModeAccum = 7,
};

struct MaskUniforms {
    float count = 0.0f;        // uMaskCount：进入数组的启用蒙版数（≤ kMaxMasks）
    float truncated = 0.0f;    // uMaskTruncated：超过蒙版数或顶点数上限
    float mode[kMaxMasks] = {};
    float inverted[kMaxMasks] = {};
    float opacity[kMaxMasks] = {};
    float feather[kMaxMasks * 2] = {};   // vec2 per mask
    float expansion[kMaxMasks] = {};
    float closed[kMaxMasks] = {};
    float vertexCount[kMaxMasks] = {};
    float vertices[kMaxMaskVerts * 2] = {};
    float inTangent[kMaxMaskVerts * 2] = {};
    float outTangent[kMaxMaskVerts * 2] = {};

    // iMask 的 CPU 覆盖度（top-down、行主序、W*H；0..1）。仅 wantCoverage 时填充。
    std::vector<float> coverage;
    int coverageW = 0;
    int coverageH = 0;

    bool hasCoverage() const {
        return coverageW > 0 && coverageH > 0 &&
               coverage.size() == static_cast<size_t>(coverageW) * static_cast<size_t>(coverageH);
    }
};

// 首条蒙版参与合成前的累加器初值：Subtract 是“从未遮罩中挖掉”，其余（含 Add）从 0 起。
inline float maskAccumulatorInitial(int firstMode) {
    return firstMode == kMaskModeSubtract ? 1.0f : 0.0f;
}

// 首条蒙版若声明 Intersect / Darken：累加器没有上一条形状可交，AE 这类首条按 Add 处理。
inline int maskFirstMode(int mode) {
    if (mode == kMaskModeIntersect || mode == kMaskModeDarken) return kMaskModeAdd;
    return mode;
}

// 蒙版 Opacity 流 → 0..1。AE 的流可能是 0..100 百分比，也可能已是 0..1；
// 用流自报上限（maxRange）判单位，避免按当前值猜单位造成 0..1% 区间的跳变。
inline float maskOpacityToUnit(double raw, double maxProp) {
    if (!std::isfinite(raw)) return 0.0f;
    const double scale = (std::isfinite(maxProp) && maxProp > 0.5 && maxProp <= 1.5)
        ? 1.0 : 100.0;
    double v = raw / scale;
    if (!std::isfinite(v) || v < 0.0) v = 0.0;
    if (v > 1.0) v = 1.0;
    return static_cast<float>(v);
}

// 把单条蒙版覆盖度（已应用 invert 与 opacity）并入累加器。
// Add 是 screen 口径 a+c-a*c（AE 的 ADD 注释即 really screen），其余按模式语义。
inline float combineMaskCoverage(float acc, float cov, int mode) {
    if (cov < 0.0f) cov = 0.0f;
    if (cov > 1.0f) cov = 1.0f;
    switch (mode) {
        case kMaskModeAdd:
            return acc + cov - acc * cov;
        case kMaskModeSubtract:
            return acc * (1.0f - cov);
        case kMaskModeIntersect:
            return acc * cov;
        case kMaskModeLighten:
            return acc > cov ? acc : cov;
        case kMaskModeDarken:
            return acc < cov ? acc : cov;
        case kMaskModeDifference: {
            const float d = acc - cov;
            return d < 0.0f ? -d : d;
        }
        case kMaskModeAccum: {
            const float sum = acc + cov;
            return sum > 1.0f ? 1.0f : sum;
        }
        default:
            return acc;
    }
}

} // namespace host
