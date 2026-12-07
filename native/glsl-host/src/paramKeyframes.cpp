// paramKeyframes.cpp —— 槽位参数的关键帧读写实现（AEGP 关键帧套件）
//
// 依据（SDK AE_GeneralPlug.h）：
//   · AEGP_StreamSuite6::{GetEffectNumParamStreams, GetNewEffectStreamByIndex,
//     DisposeStream, DisposeStreamValue, GetNewStreamValue, SetStreamValue}——
//     数组索引 0 是效果输入层，其后与 PF 参数表同序；SetStreamValue「only legal to call
//     when AEGP_GetStreamNumKFs==0 or NO_DATA」，正好是删光键之后的写回通道；
//   · AEGP_KeyframeSuite5::{GetStreamNumKFs, GetKeyframeTime, InsertKeyframe,
//     GetNewKeyframeValue, DeleteKeyframe, SetKeyframeValue}——写操作标 UNDOABLE；
//   · AEGP_PFInterfaceSuite1::AEGP_GetNewEffectForEffect——效果句柄来源；
//   · AEGP_EffectSuite4::AEGP_DisposeEffect——效果句柄释放；
//   · AEGP_UtilitySuite6::{StartUndoGroup, EndUndoGroup}——把一次手势（删光 / 首次插键）
//     收成**一条**撤销，而不是每个键一条。
//
// 键值类型：槽位分量是 PF_Param_FLOAT_SLIDER → 流类型 AEGP_StreamType_OneD，
// 值走 AEGP_StreamVal2.one_d（A_FpLong）。真机探针实测 0.35 往返无损。
//
// 时刻一律用图层时间（PF_InData::current_time/time_scale 构造 A_Time）——
// UI 上下文的 current_time 是否等于播放头尚未真机取证，故每行日志都带 time/scale，
// 真机可用它对照时间线位置。
#include "paramKeyframes.h"
#include "renderer.h"      // ensureAegpPluginId（AEGP plugin id 单点注册）
#include "errorLog.h"      // as_effect_host.log 追加（与 rfLog/srLog 同文件同互斥）
#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <windows.h>       // InterlockedDecrement（日志预算，与 rfLog/camLog 同款）

namespace host {
namespace {

// 套件/效果句柄取不到时按进程级短路：DRAW 每帧都会构造会话，不能每帧写一行失败日志
static bool s_unavailable = false;

// 诊断日志：成功路径覆盖关键帧状态变化，失败路径在拖拽热路径里会逐事件触发——
// 与 camLog/rfLog 同款进程级预算（默认 400 条，AS_EFFECT_HOST_LOG=1 解除）
void kfLog(const char* stage, int paramIndex, long v10000, long extra) {
    static const bool s_verbose = std::getenv("AS_EFFECT_HOST_LOG") != nullptr;
    static LONG volatile s_budget = 400;
    if (!s_verbose && InterlockedDecrement(&s_budget) < 0) return;
    const std::string path = host::diagLogFilePath("as_effect_host.log");
    if (path.empty()) return;
    host::maybeRotateDiagLog();
    host::lockDiagAppend();
    {
        char body[192];
        std::snprintf(body, sizeof(body), "kf-%s p=%d v=%ld x=%ld", stage, paramIndex, v10000, extra);
        host::appendDiagLogLine(body);
    }
    host::unlockDiagAppend();
}

// 诊断行里补时刻：写键类操作的落点必须能事后对照时间线（见文件头）
void kfLogTime(const char* stage, int paramIndex, long v10000,
               const PF_InData* in_data, long keyCount) {
    static const bool s_verbose = std::getenv("AS_EFFECT_HOST_LOG") != nullptr;
    static LONG volatile s_budget = 400;
    if (!s_verbose && InterlockedDecrement(&s_budget) < 0) return;
    const std::string path = host::diagLogFilePath("as_effect_host.log");
    if (path.empty()) return;
    host::maybeRotateDiagLog();
    host::lockDiagAppend();
    {
        char body[224];
        std::snprintf(body, sizeof(body), "kf-%s p=%d v=%ld t=%ld s=%u n=%ld",
                      stage, paramIndex, v10000,
                      in_data ? (long)in_data->current_time : -1L,
                      in_data ? (unsigned)in_data->time_scale : 0u,
                      keyCount);
        host::appendDiagLogLine(body);
    }
    host::unlockDiagAppend();
}

// 当前时刻（图层时间）到 A_Time
A_Time layerTimeNow(const PF_InData* in_data) {
    A_Time t;
    std::memset(&t, 0, sizeof(t));
    if (in_data) {
        t.value = in_data->current_time;
        t.scale = static_cast<A_u_long>(in_data->time_scale);
    }
    return t;
}

// 两个 A_Time 是否同一时刻：交叉相乘（A_long 32 位 × time_scale 量级远低于 LLONG_MAX）
bool sameTime(const A_Time& a, const A_Time& b) {
    if (a.scale == 0 || b.scale == 0) return false;
    return static_cast<long long>(a.value) * static_cast<long long>(b.scale) ==
           static_cast<long long>(b.value) * static_cast<long long>(a.scale);
}

} // namespace

KeyframeSession::KeyframeSession(PF_InData* in_data) : in_data_(in_data) {
    if (s_unavailable || !in_data_ || !in_data_->pica_basicP) return;
    pica_ = in_data_->pica_basicP;
    if (!ensureAegpPluginId(pica_, &aegpId_)) { s_unavailable = true; kfLog("session-no-id", -1, 0, 0); return; }
    if (pica_->AcquireSuite(kAEGPPFInterfaceSuite, kAEGPPFInterfaceSuiteVersion1, &pfSuite_) != kSPNoError ||
        pica_->AcquireSuite(kAEGPStreamSuite, kAEGPStreamSuiteVersion6, &streamSuite_) != kSPNoError ||
        pica_->AcquireSuite(kAEGPKeyframeSuite, kAEGPKeyframeSuiteVersion5, &kfSuite_) != kSPNoError ||
        pica_->AcquireSuite(kAEGPEffectSuite, kAEGPEffectSuiteVersion4, &effectSuite_) != kSPNoError ||
        pica_->AcquireSuite(kAEGPUtilitySuite, kAEGPUtilitySuiteVersion6, &utilSuite_) != kSPNoError) {
        s_unavailable = true;
        kfLog("session-no-suite", -1, 0, 0);
        return;
    }
    const AEGP_PFInterfaceSuite1* pf = static_cast<const AEGP_PFInterfaceSuite1*>(pfSuite_);
    if (pf->AEGP_GetNewEffectForEffect(aegpId_, in_data_->effect_ref, &effectH_) != A_Err_NONE || !effectH_) {
        s_unavailable = true;
        kfLog("session-no-effect", -1, 0, 0);
        return;
    }
    ok_ = true;
}

KeyframeSession::~KeyframeSession() {
    if (!pica_) return;
    if (effectH_ && effectSuite_)
        static_cast<const AEGP_EffectSuite4*>(effectSuite_)->AEGP_DisposeEffect(effectH_);
    if (utilSuite_) pica_->ReleaseSuite(kAEGPUtilitySuite, kAEGPUtilitySuiteVersion6);
    if (effectSuite_) pica_->ReleaseSuite(kAEGPEffectSuite, kAEGPEffectSuiteVersion4);
    if (kfSuite_) pica_->ReleaseSuite(kAEGPKeyframeSuite, kAEGPKeyframeSuiteVersion5);
    if (streamSuite_) pica_->ReleaseSuite(kAEGPStreamSuite, kAEGPStreamSuiteVersion6);
    if (pfSuite_) pica_->ReleaseSuite(kAEGPPFInterfaceSuite, kAEGPPFInterfaceSuiteVersion1);
}

AEGP_StreamRefH KeyframeSession::streamFor(int paramIndex) const {
    if (!ok_ || !streamSuite_ || !effectH_ || paramIndex < 0) return nullptr;
    const AEGP_StreamSuite6* ss = static_cast<const AEGP_StreamSuite6*>(streamSuite_);
    AEGP_StreamRefH h = nullptr;
    if (ss->AEGP_GetNewEffectStreamByIndex(aegpId_, effectH_,
                                           static_cast<PF_ParamIndex>(paramIndex), &h) != A_Err_NONE)
        return nullptr;
    return h;
}

// 在已打开的流里找「当帧那个键」的下标。found=false 表示当帧没有键。
bool KeyframeSession::keyIndexAtTime(AEGP_StreamRefH h, AEGP_KeyframeIndex* outIdx) const {
    *outIdx = 0;
    const AEGP_KeyframeSuite5* kf = static_cast<const AEGP_KeyframeSuite5*>(kfSuite_);
    A_long count = 0;
    if (kf->AEGP_GetStreamNumKFs(h, &count) != A_Err_NONE || count <= 0) return false;
    const A_Time now = layerTimeNow(in_data_);
    for (A_long i = 0; i < count; ++i) {
        A_Time t;
        std::memset(&t, 0, sizeof(t));
        if (kf->AEGP_GetKeyframeTime(h, i, AEGP_LTimeMode_LayerTime, &t) != A_Err_NONE) continue;
        if (sameTime(t, now)) {
            *outIdx = i;
            return true;
        }
    }
    return false;
}

bool KeyframeSession::State(int paramIndex, KfState* out) const {
    if (out) *out = KfState{};
    if (!out || !ok_ || !kfSuite_) return false;
    AEGP_StreamRefH h = streamFor(paramIndex);
    if (!h) return false;
    const AEGP_KeyframeSuite5* kf = static_cast<const AEGP_KeyframeSuite5*>(kfSuite_);
    A_long count = 0;
    const A_Err e = kf->AEGP_GetStreamNumKFs(h, &count);
    AEGP_KeyframeIndex idx = 0;
    const bool onKey = (e == A_Err_NONE) && keyIndexAtTime(h, &idx);
    static_cast<const AEGP_StreamSuite6*>(streamSuite_)->AEGP_DisposeStream(h);
    if (e != A_Err_NONE) return false;
    out->valid = true;
    out->keyCount = count;
    out->hasKeys = count > 0;
    out->onKeyAtCurrentTime = onKey;
    out->onKeyIndex = onKey ? static_cast<int>(idx) : -1;
    return true;
}

bool KeyframeSession::InsertKeyAtCurrentTime(int paramIndex, double value, bool hasKeys, bool onKey) const {
    // hasKeys/onKey 只用于日志与快路径判断：真正落点一律现场扫描（缓存可能过期）
    (void)onKey;
    if (hasKeys) return WriteValue(paramIndex, value, hasKeys, onKey);
    AEGP_StreamRefH h = streamFor(paramIndex);
    if (!h) return false;
    const AEGP_KeyframeSuite5* kf = static_cast<const AEGP_KeyframeSuite5*>(kfSuite_);
    const A_Time now = layerTimeNow(in_data_);
    bool ok = false;
    AEGP_KeyframeIndex idx = 0;
    if (utilSuite_) static_cast<const AEGP_UtilitySuite6*>(utilSuite_)->AEGP_StartUndoGroup("AS Effect Host Keyframe");
    ok = kf->AEGP_InsertKeyframe(h, AEGP_LTimeMode_LayerTime, &now, &idx) == A_Err_NONE;
    if (ok) {
        AEGP_StreamValue2 v;
        std::memset(&v, 0, sizeof(v));
        v.streamH = h;
        v.val.one_d = static_cast<A_FpLong>(value);
        ok = kf->AEGP_SetKeyframeValue(h, idx, &v) == A_Err_NONE;
        if (!ok) kf->AEGP_DeleteKeyframe(h, idx);   // 写值失败：撤掉刚插的键，别留半成品
    }
    if (utilSuite_) static_cast<const AEGP_UtilitySuite6*>(utilSuite_)->AEGP_EndUndoGroup();
    static_cast<const AEGP_StreamSuite6*>(streamSuite_)->AEGP_DisposeStream(h);
    kfLogTime(ok ? "insert-ok" : "insert-fail", paramIndex, (long)(value * 10000.0), in_data_, 1);
    return ok;
}

bool KeyframeSession::DeleteAllKeys(int paramIndex) const {
    AEGP_StreamRefH h = streamFor(paramIndex);
    if (!h) return false;
    const AEGP_KeyframeSuite5* kf = static_cast<const AEGP_KeyframeSuite5*>(kfSuite_);
    const AEGP_StreamSuite6* ss = static_cast<const AEGP_StreamSuite6*>(streamSuite_);
    A_long count = 0;
    if (kf->AEGP_GetStreamNumKFs(h, &count) != A_Err_NONE) {
        ss->AEGP_DisposeStream(h);
        return false;
    }
    // 删光前记下当帧的流值：删完用 SetStreamValue 写回（SDK 限定「numKFs==0 时才合法」），
    // 让「关秒表」的观感等于「值停在关闭那一刻」，而不是掉到某个键的值上
    A_FpLong keepValue = 0.0;
    bool haveKeep = false;
    {
        A_Time now = layerTimeNow(in_data_);
        AEGP_StreamValue2 cur;
        std::memset(&cur, 0, sizeof(cur));
        if (ss->AEGP_GetNewStreamValue(aegpId_, h, AEGP_LTimeMode_LayerTime, &now,
                                       /*pre_expressionB=*/0, &cur) == A_Err_NONE) {
            keepValue = static_cast<A_FpLong>(cur.val.one_d);
            haveKeep = true;
            ss->AEGP_DisposeStreamValue(&cur);
        }
    }
    if (utilSuite_) static_cast<const AEGP_UtilitySuite6*>(utilSuite_)->AEGP_StartUndoGroup("AS Effect Host Delete Keyframes");
    bool ok = true;
    for (A_long i = count - 1; i >= 0; --i) {
        if (kf->AEGP_DeleteKeyframe(h, i) != A_Err_NONE) {
            ok = false;
            break;
        }
    }
    if (ok && haveKeep) {
        AEGP_StreamValue2 v;
        std::memset(&v, 0, sizeof(v));
        v.streamH = h;
        v.val.one_d = keepValue;
        // 只在该参数确实已无键时调用（SDK 限定）；失败不影响「键已删」这个主结果
        ss->AEGP_SetStreamValue(aegpId_, h, &v);
    }
    if (utilSuite_) static_cast<const AEGP_UtilitySuite6*>(utilSuite_)->AEGP_EndUndoGroup();
    ss->AEGP_DisposeStream(h);
    kfLogTime(ok ? "delete-all" : "delete-fail", paramIndex,
              haveKeep ? (long)(keepValue * 10000.0) : 0, in_data_, ok ? 0 : count);
    return ok;
}

bool KeyframeSession::WriteValue(int paramIndex, double value, bool hasKeys, bool onKey) const {
    (void)onKey;   // 落点以现场扫描为准：缓存里的「当帧有键」可能已过期
    if (kfWriteMode(hasKeys, onKey) == KfWriteMode::StaticValue) return false;
    AEGP_StreamRefH h = streamFor(paramIndex);
    if (!h) return false;
    const AEGP_KeyframeSuite5* kf = static_cast<const AEGP_KeyframeSuite5*>(kfSuite_);
    const AEGP_StreamSuite6* ss = static_cast<const AEGP_StreamSuite6*>(streamSuite_);
    const A_Time now = layerTimeNow(in_data_);
    AEGP_KeyframeIndex idx = 0;
    bool inserted = false;
    bool ok = true;
    if (!keyIndexAtTime(h, &idx)) {
        ok = kf->AEGP_InsertKeyframe(h, AEGP_LTimeMode_LayerTime, &now, &idx) == A_Err_NONE;
        inserted = ok;
        if (ok) {
            // 插键不承诺回填正确的键下标（SDK 只保证「该时刻已有键则流不变」）：
            // 用读回的键时刻校验，不符合就放弃本次写，绝不盲写 SetKeyframeValue
            A_Time got;
            std::memset(&got, 0, sizeof(got));
            const bool idxOk = kf->AEGP_GetKeyframeTime(h, idx, AEGP_LTimeMode_LayerTime, &got) == A_Err_NONE &&
                               sameTime(got, now);
            if (!idxOk) {
                const int scannedIdx = 0;
                if (!keyIndexAtTime(h, &idx)) {
                    kf->AEGP_DeleteKeyframe(h, (AEGP_KeyframeIndex)scannedIdx);
                    ok = false;
                }
            }
        }
        if (ok) kfLogTime("auto-key", paramIndex, (long)(value * 10000.0), in_data_, 1);
    }
    if (ok) {
        AEGP_StreamValue2 v;
        std::memset(&v, 0, sizeof(v));
        v.streamH = h;
        v.val.one_d = static_cast<A_FpLong>(value);
        ok = kf->AEGP_SetKeyframeValue(h, idx, &v) == A_Err_NONE;
        if (!ok && inserted) kf->AEGP_DeleteKeyframe(h, idx);   // 回滚：别留一个旧值的键
    }
    ss->AEGP_DisposeStream(h);
    if (!ok) kfLogTime("write-fail", paramIndex, (long)(value * 10000.0), in_data_, 0);
    return ok;
}

void KeyframeSession::log(const char* stage, int paramIndex, int a, int b) const {
    kfLog(stage, paramIndex, a, b);
}

} // namespace host
