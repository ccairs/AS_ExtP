#pragma once
// paramKeyframes.h —— 槽位参数的关键帧读写（AEGP 关键帧套件，路径已真机探针验证）
//
// 背景：槽位参数全部 PF_PUI_NO_ECW_UI，ECW 里没有原生行，因此没有原生秒表；
// 秒表由「参数」组里的自绘画布逐行绘制（见 customUI.cpp），点击与写值要自己落键。
//
// 真机探针结论（AE 2023，as_effect_host.log 的 kf-probe 行）：
//   · 四个套件（PF接口/流/关键帧/效果）均可获取；
//   · AEGP_GetEffectLayer / AEGP_GetNewEffectForEffect 在 PF_Event_DRAW、
//     PF_Event_DO_CLICK 与 PF_Cmd_USER_CHANGED_PARAM 三个上下文**都成功**
//     （SDK 文档只承诺前两者里的 DRAW/RENDER/FRAME_SETUP，实测更宽松）；
//   · 隐藏槽位流（数组索引 = PF 参数索引，0 是输入层）可读类型/键数，
//     插键、读键值、删键全部返回 0。
//
// 用法：一次 UI 回调内建一个 KeyframeSession（构造时取套件与效果句柄，析构释放），
// 再按需对多个槽位读写——不要每个槽位各取一遍套件（每次都是 effect 句柄查询）。
//
// 上下文：AEGP 非线程安全，只能从主线程的 UI 回调（DRAW / DO_CLICK / UCP / DRAG）
// 使用；渲染线程（SMART_RENDER）不得调用。
#include "AEConfig.h"
#include "AE_Effect.h"
#include "AE_GeneralPlug.h"
#include "paramKeyframePolicy.h"

namespace host {

// 单个参数流的关键帧状态
struct KfState {
    bool valid = false;             // 查询成功（false = 套件不可用/流取不到，按「未知」处理）
    bool hasKeys = false;
    bool onKeyAtCurrentTime = false;
    int onKeyIndex = -1;            // 当帧键的下标（-1 = 当帧没有键）
    A_long keyCount = 0;
    KfIconState icon() const {
        return valid ? kfIconState(hasKeys, onKeyAtCurrentTime) : KfIconState::Off;
    }
};

class KeyframeSession {
public:
    explicit KeyframeSession(PF_InData* in_data);
    ~KeyframeSession();
    KeyframeSession(const KeyframeSession&) = delete;
    KeyframeSession& operator=(const KeyframeSession&) = delete;

    bool ok() const { return ok_; }

    // 读该参数的键状态（paramIndex = PF 参数索引，即 slotCompIndex(slot, comp)）
    bool State(int paramIndex, KfState* out) const;

    // 开启关键帧：在当帧插入一个键并写入 value。返回 false = 写失败（调用方保持原值）。
    bool InsertKeyAtCurrentTime(int paramIndex, double value, bool hasKeys, bool onKey) const;

    // 关闭关键帧：删掉该参数全部键，并把静态值留在 value 上。返回 false = 删失败。
    bool DeleteAllKeys(int paramIndex) const;

    // 写值：按 kfWriteMode 决定改当帧的键 / 补键 / 什么都不做（静态值由调用方走 PF 通道）
    bool WriteValue(int paramIndex, double value, bool hasKeys, bool onKey) const;

private:
    AEGP_StreamRefH streamFor(int paramIndex) const;   // 调用方负责 AEGP_DisposeStream
    bool keyIndexAtTime(AEGP_StreamRefH h, AEGP_KeyframeIndex* outIdx) const;  // 当帧有键返回 true
    void log(const char* stage, int paramIndex, int a, int b) const;

    PF_InData* in_data_ = nullptr;
    SPBasicSuite* pica_ = nullptr;
    AEGP_PluginID aegpId_ = 0;
    const void* pfSuite_ = nullptr;
    const void* streamSuite_ = nullptr;
    const void* kfSuite_ = nullptr;
    const void* effectSuite_ = nullptr;
    const void* utilSuite_ = nullptr;   // 撤销组（一次手势收成一条撤销）
    AEGP_EffectRefH effectH_ = nullptr;
    bool ok_ = false;
};

} // namespace host
