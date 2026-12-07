#pragma once
// paramKeyframePolicy.h —— 自绘秒表的两个判据（纯逻辑，可单测）
//
// 槽位参数全部 PF_PUI_NO_ECW_UI（ECW 无原生行），秒表由画布自绘。点击与写值的
// 分支判据集中在这里，避免「画上去的态」和「点下去的动作」各写一份。
//
// 点击语义对齐 AE 原生（不是 PPro）：秒表关 → 关掉时在当帧插入一个关键帧；
// 秒表开 → 直接删掉该参数的全部关键帧，不弹确认框。
// 写值语义：参数有关键帧时写的是当帧的键（当帧无键就补一个），否则写静态值。
namespace host {

// 秒表点击动作
enum class KfClickAction {
    InsertKey,   // 当前无关键帧：开启关键帧（当帧插键）
    DeleteAll,   // 已有关键帧：关闭关键帧（删掉该参数全部键）
};

inline KfClickAction kfClickAction(bool hasKeys) {
    return hasKeys ? KfClickAction::DeleteAll : KfClickAction::InsertKey;
}

// 写值方式：决定这个数值写到「当帧的键」还是「静态值」
enum class KfWriteMode {
    StaticValue,     // 无关键帧：走原生参数通道（PF_SetParams 那条路）
    ExistingKey,     // 当帧已有键：直接改该键的值
    NewKey,          // 有关键帧但当帧没有键：当帧补一个键再写值
};

inline KfWriteMode kfWriteMode(bool hasKeys, bool onKeyAtCurrentTime) {
    if (!hasKeys) return KfWriteMode::StaticValue;
    return onKeyAtCurrentTime ? KfWriteMode::ExistingKey : KfWriteMode::NewKey;
}

// 秒表三态（画布绘制用）：无键 / 有键但当前帧不在键上 / 当前帧正好是键
enum class KfIconState {
    Off,
    On,
    OnCurrentKey,
};

inline KfIconState kfIconState(bool hasKeys, bool onKeyAtCurrentTime) {
    if (!hasKeys) return KfIconState::Off;
    return onKeyAtCurrentTime ? KfIconState::OnCurrentKey : KfIconState::On;
}

} // namespace host
