// test_param_keyframe_policy.cpp —— 自绘秒表判据单测（纯逻辑，无 AE/AEGP 依赖）。
//
// 被守护的事实：
//   · 点击语义对齐 AE 原生——秒表关（无键）时点击在当帧插键；秒表开（有键）时点击
//     删掉该参数全部键。不弹确认框（PPro 才弹，AE 直接删、可撤销）。
//   · 写值语义——只有已有关键帧的参数才走关键帧通道；当帧已有键就改那个键，
//     当帧没有键就先补一个（AE 原生「秒表开着改数值＝当帧打帧」）。
//   · 图标三态与写值分支同源：无键＝Off、有键但当前帧不在键上＝On、当前帧正好是键＝OnCurrentKey。
#include <iostream>

#undef NDEBUG   // Release（/DNDEBUG）会把 assert 编译成空操作，断言必须保持生效
#include <cassert>

#include "paramKeyframePolicy.h"

namespace {

using host::KfClickAction;
using host::KfIconState;
using host::KfWriteMode;

void test_click_action() {
    // 无键 → 开启关键帧（当帧插键）
    assert(host::kfClickAction(false) == KfClickAction::InsertKey);
    // 有键 → 关闭关键帧（删光全部键，不弹确认）
    assert(host::kfClickAction(true) == KfClickAction::DeleteAll);
}

void test_write_mode() {
    // 无关键帧：写静态值，走原生参数通道
    assert(host::kfWriteMode(false, false) == KfWriteMode::StaticValue);
    // 无关键帧时 onKey 无意义（AE 里不存在这种情况），仍按静态值处理，不得误判成写键
    assert(host::kfWriteMode(false, true) == KfWriteMode::StaticValue);
    // 有关键帧且当帧正好是键：改那个键
    assert(host::kfWriteMode(true, true) == KfWriteMode::ExistingKey);
    // 有关键帧但当帧没有键：先补键再写（拖动滑条到新时刻的那一下）
    assert(host::kfWriteMode(true, false) == KfWriteMode::NewKey);
}

void test_icon_state() {
    assert(host::kfIconState(false, false) == KfIconState::Off);
    assert(host::kfIconState(false, true) == KfIconState::Off);
    assert(host::kfIconState(true, false) == KfIconState::On);
    assert(host::kfIconState(true, true) == KfIconState::OnCurrentKey);
}

} // namespace

void runParamKeyframePolicyTests() {
    test_click_action();
    test_write_mode();
    test_icon_state();
    std::cout << "ALL PARAM KEYFRAME POLICY TESTS PASSED\n";
}
