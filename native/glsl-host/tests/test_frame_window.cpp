// test_frame_window.cpp —— 渲染窗口换算单测（纯逻辑，无 AE 依赖）。
//
// 被守护的事实：渲染基准恒为「图层画面」——uv / uResolution / uAspect 都以画面为准。
// AE 下发的 buffer 可能比画面大（扩边余量），也可能只覆盖画面的一块（查看器 ROI /
// 分块请求）；两种情形都必须换算出「窗口 = buffer ∩ 画面」及其在 buffer 与渲染目标
// 内的位置。无法可靠换算时回退整块 buffer（保持既有行为）。
//
// 覆盖：
//   · 恒等：buffer == 画面、origin 为 0
//   · 四边等量扩边（origin 为负）/ 单边非对称扩边
//   · 局部请求（buffer 比画面小）：窗口在画面内的位置由 origin 决定
//   · 局部请求越过画面右下边缘：窗口被裁，buffer 余量不参与
//   · 回退：非 1:1 采样、尺寸非法、buffer 与画面无交集
#include <iostream>
#include <cstdint>

#undef NDEBUG   // Release（/DNDEBUG）会把 assert 编译成空操作，断言必须保持生效
#include <cassert>

#include "frameWindow.h"

namespace {

void test_identity() {
    // buffer 与画面逐像素重合：窗口 = 整块 buffer，渲染目标 = 画面
    const host::FrameWindow w = host::frameWindowOf(0, 0, 1920, 1080, 1920, 1080, true);
    assert(w.offsetX == 0 && w.offsetY == 0);
    assert(w.width == 1920 && w.height == 1080);
    assert(!w.cropped);
    assert(w.frameAligned);
    assert(w.renderW == 1920 && w.renderH == 1080);
    assert(w.texX == 0 && w.texY == 0);
}

void test_symmetric_margin() {
    // 四边各扩 40px：buffer 2000x1160，画面左上角在 buffer 内 (40,40)
    const host::FrameWindow w = host::frameWindowOf(-40, -40, 2000, 1160, 1920, 1080, true);
    assert(w.offsetX == 40 && w.offsetY == 40);
    assert(w.width == 1920 && w.height == 1080);
    assert(w.cropped);            // buffer 余量不参与，需透传
    assert(w.frameAligned);
    assert(w.texX == 0 && w.texY == 0);   // 窗口即整幅画面
}

void test_asymmetric_margin() {
    // 只在右侧/下方扩边：画面仍从 buffer 原点起，窗口尺寸 = 画面尺寸
    const host::FrameWindow w = host::frameWindowOf(0, 0, 2000, 1160, 1920, 1080, true);
    assert(w.offsetX == 0 && w.offsetY == 0);
    assert(w.width == 1920 && w.height == 1080);
    assert(w.cropped);
    assert(w.texX == 0 && w.texY == 0);
    // 只在左侧扩边：X 偏移 40、Y 恒等
    const host::FrameWindow l = host::frameWindowOf(-40, 0, 1960, 1080, 1920, 1080, true);
    assert(l.offsetX == 40 && l.offsetY == 0);
    assert(l.width == 1920 && l.height == 1080);
    assert(l.cropped);
    assert(l.texX == 0 && l.texY == 0);
}

void test_partial_request() {
    // 局部请求：buffer 只有画面的一块（1920x1080 画面里的 960x540），窗口 = 整块 buffer，
    // 但它在画面里的位置是 (0,0)——渲染目标仍是整幅画面
    const host::FrameWindow q = host::frameWindowOf(0, 0, 960, 540, 1920, 1080, true);
    assert(q.offsetX == 0 && q.offsetY == 0);
    assert(q.width == 960 && q.height == 540);
    assert(!q.cropped);                         // 整块 buffer 都参与
    assert(q.frameAligned);
    assert(q.renderW == 1920 && q.renderH == 1080);
    assert(q.texX == 0 && q.texY == 0);
    // 真机实测的 ROI 请求：buffer 1522x412、origin (199,149)→ 窗口落在画面同一位置
    const host::FrameWindow r = host::frameWindowOf(199, 149, 1522, 412, 1920, 1080, true);
    assert(r.offsetX == 0 && r.offsetY == 0);
    assert(r.width == 1522 && r.height == 412);
    assert(!r.cropped);
    assert(r.texX == 199 && r.texY == 149);
}

void test_partial_request_clipped_by_frame() {
    // 局部请求越过画面右下边缘：窗口只保留画面内的部分，buffer 余量不参与
    const host::FrameWindow w = host::frameWindowOf(1700, 900, 400, 300, 1920, 1080, true);
    assert(w.offsetX == 0 && w.offsetY == 0);
    assert(w.width == 220 && w.height == 180);
    assert(w.cropped);
    assert(w.texX == 1700 && w.texY == 900);
    // 扩边只覆盖一部分画面（右侧被裁）：窗口在 buffer 内偏移 = 扩边量，尺寸小于画面
    const host::FrameWindow q = host::frameWindowOf(-40, -40, 1900, 1080, 1920, 1080, true);
    assert(q.offsetX == 40 && q.offsetY == 40);
    assert(q.width == 1860 && q.height == 1040);
    assert(q.cropped);
    assert(q.renderW == 1920 && q.renderH == 1080);
    assert(q.texX == 0 && q.texY == 0);
}

void test_fallback_downsample() {
    // 非 1:1 采样：几何上完全可裁（20+1920 ≤ 1960、20+1080 ≤ 1120），只因采样比
    // 不是 1:1 才必须回退——否则 origin 与画面尺寸尺度不一致，换算会错
    const host::FrameWindow w = host::frameWindowOf(-20, -20, 1960, 1120, 1920, 1080, false);
    assert(!w.cropped && w.width == 1960 && w.height == 1120);
    assert(!w.frameAligned);
    assert(w.renderW == 1960 && w.renderH == 1120);   // 渲染目标退回整块 buffer
    assert(w.texX == 0 && w.texY == 0);
}

void test_fallback_invalid() {
    const host::FrameWindow z = host::frameWindowOf(0, 0, 0, 0, 1920, 1080, true);
    assert(!z.cropped && !z.frameAligned);
    assert(host::frameWindowOf(0, 0, 1920, 1080, 0, 0, true).renderW == 1920);
    // 负尺寸/空画面一律回退，窗口尺寸照抄 buffer 的非负部分（调用方另有 >0 守卫）
    const host::FrameWindow w = host::frameWindowOf(-40, -40, 100, 100, -5, 1080, true);
    assert(!w.cropped && !w.frameAligned);
    assert(w.width == 100 && w.height == 100);
    // buffer 完全在画面外（局部请求的 origin 超出画面）：无交集，回退整块 buffer
    const host::FrameWindow o = host::frameWindowOf(5000, 0, 400, 300, 1920, 1080, true);
    assert(!o.frameAligned);
    assert(o.width == 400 && o.height == 300);
}

} // namespace

void runFrameWindowTests() {
    test_identity();
    test_symmetric_margin();
    test_asymmetric_margin();
    test_partial_request();
    test_partial_request_clipped_by_frame();
    test_fallback_downsample();
    test_fallback_invalid();
    std::cout << "ALL FRAME WINDOW TESTS PASSED\n";
}
