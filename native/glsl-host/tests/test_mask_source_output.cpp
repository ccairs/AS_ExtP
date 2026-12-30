// @maskSource 的 SmartFX 输出范围单测（纯逻辑，无 AE 依赖）。
#include <iostream>

#undef NDEBUG
#include <cassert>

#include "maskSourceOutput.h"

namespace {

void testNoDirectiveKeepsCheckoutRange() {
    host::LayerOutputRect r{1, 2, 3, 4};
    const host::LayerOutputRect fullRequest{-19, -10, 211, 118};
    assert(!host::maskSourceFullLayerRect(false, true, true, 192, 108, fullRequest, &r));
    assert(r.left == 1 && r.top == 2 && r.right == 3 && r.bottom == 4);
}

void testDirectiveExpandsToFullLayer() {
    host::LayerOutputRect r;
    const host::LayerOutputRect fullRequest{-19, -10, 211, 118};
    assert(host::maskSourceFullLayerRect(true, true, true, 192, 108, fullRequest, &r));
    assert(r.left == 0 && r.top == 0 && r.right == 192 && r.bottom == 108);

    const host::LayerOutputRect exactRequest{0, 0, 192, 108};
    assert(host::maskSourceFullLayerRect(true, true, true, 192, 108, exactRequest, &r));
    assert(r.left == 0 && r.top == 0 && r.right == 192 && r.bottom == 108);

    // 上游扩边的检出范围超出画面：扩到整层时由调用方取并集，不丢掉画面外余量。
    const host::LayerOutputRect marginRequest{-20, -10, 212, 118};
    assert(host::maskSourceFullLayerRect(true, true, true, 192, 108, marginRequest, &r));
}

void testPartialRoiDoesNotExpand() {
    host::LayerOutputRect r{1, 2, 3, 4};
    const host::LayerOutputRect roi{40, 30, 180, 100};
    assert(!host::maskSourceFullLayerRect(true, true, true, 192, 108, roi, &r));
    assert(r.left == 1 && r.top == 2 && r.right == 3 && r.bottom == 4);
    const host::LayerOutputRect almost{0, 0, 191, 108};
    assert(!host::maskSourceFullLayerRect(true, true, true, 192, 108, almost, &r));
}

void testUnsafeInputsDoNotExpand() {
    host::LayerOutputRect r{1, 2, 3, 4};
    const host::LayerOutputRect fullRequest{0, 0, 192, 108};
    assert(!host::maskSourceFullLayerRect(true, false, true, 192, 108, fullRequest, &r));
    assert(!host::maskSourceFullLayerRect(true, true, false, 192, 108, fullRequest, &r));
    assert(!host::maskSourceFullLayerRect(true, true, true, 0, 108, fullRequest, &r));
    assert(!host::maskSourceFullLayerRect(true, true, true, 192, -1, fullRequest, &r));
    assert(r.left == 1 && r.top == 2 && r.right == 3 && r.bottom == 4);
    assert(!host::maskSourceFullLayerRect(true, true, true, 192, 108, fullRequest, nullptr));
}

} // namespace

void runMaskSourceOutputTests() {
    testNoDirectiveKeepsCheckoutRange();
    testDirectiveExpandsToFullLayer();
    testPartialRoiDoesNotExpand();
    testUnsafeInputsDoNotExpand();
    std::cout << "ALL MASK SOURCE OUTPUT TESTS PASSED\n";
}
