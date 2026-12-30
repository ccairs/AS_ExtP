// aeMasks.cpp —— 渲染期读取当前图层的蒙版数据（几何/参数 + 可选覆盖度）。
//
// 与 aeLights.cpp 同一降级纪律：任何 AEGP 套件/流失败都只返回已取到的部分（默认全零），
// 不让蒙版读取失败影响普通渲染。只读当前图层自己的 ADBE Mask Parade。
#include "aeMasks.h"
#include "renderer.h"
#include "AE_Effect.h"
#include "AE_EffectCBSuites.h"
#include "AE_GeneralPlug.h"
#include "PF_Masks.h"
#include "errorLog.h"
#include <windows.h>
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace host {
namespace {

void maskLog(const char* stage, const char* detail) {
    static LONG volatile s_budget = 300;
    static const bool s_verbose = std::getenv("AS_EFFECT_HOST_LOG") != nullptr;
    if (!s_verbose && InterlockedDecrement(&s_budget) < 0) return;
    const std::string path = host::diagLogFilePath("as_effect_host.log");
    if (path.empty()) return;
    host::maybeRotateDiagLog();
    host::lockDiagAppend();
    {
        std::string one = std::string("mask-") + stage + " " + (detail ? detail : "");
        host::appendDiagLogLine(one.c_str());
    }
    host::unlockDiagAppend();
}

class SuiteGuard {
public:
    explicit SuiteGuard(SPBasicSuite* pica) : pica_(pica) {}
    ~SuiteGuard() {
        if (!pica_) return;
        for (int i = n_ - 1; i >= 0; --i) pica_->ReleaseSuite(names_[i], vers_[i]);
    }
    SuiteGuard(const SuiteGuard&) = delete;
    SuiteGuard& operator=(const SuiteGuard&) = delete;

    bool acquire(const char* name, int32_t version, const void** out) {
        if (!pica_ || n_ >= kMaxSuites) return false;
        const void* su = nullptr;
        if (pica_->AcquireSuite(name, version, &su) != kSPNoError || !su) return false;
        names_[n_] = name;
        vers_[n_] = version;
        ++n_;
        *out = su;
        return true;
    }

private:
    static constexpr int kMaxSuites = 6;
    SPBasicSuite* pica_ = nullptr;
    const char* names_[kMaxSuites] = {};
    int32_t vers_[kMaxSuites] = {};
    int n_ = 0;
};

// 读 mask 的 OneD 流（opacity / expansion）。
bool readMaskOneD(const AEGP_StreamSuite6* ss, AEGP_PluginID id, AEGP_MaskRefH mask,
                  AEGP_MaskStream which, const A_Time* time, double* out, double* maxOut) {
    if (!ss || !mask || !out) return false;
    AEGP_StreamRefH stream = nullptr;
    if (ss->AEGP_GetNewMaskStream(id, mask, which, &stream) != A_Err_NONE || !stream) {
        return false;
    }
    bool ok = false;
    AEGP_StreamType ty = AEGP_StreamType_NO_DATA;
    if (ss->AEGP_GetStreamType(stream, &ty) == A_Err_NONE && ty == AEGP_StreamType_OneD) {
        if (maxOut) {
            AEGP_StreamFlags flags = 0;
            A_FpLong minP = 0, maxP = 0;
            if (ss->AEGP_GetStreamProperties(stream, &flags, &minP, &maxP) == A_Err_NONE &&
                (flags & AEGP_StreamFlag_HAS_MAX) != 0 &&
                std::isfinite(static_cast<double>(maxP))) {
                *maxOut = static_cast<double>(maxP);
            }
        }
        AEGP_StreamValue2 val;
        std::memset(&val, 0, sizeof(val));
        if (ss->AEGP_GetNewStreamValue(id, stream, AEGP_LTimeMode_CompTime, time, false, &val) ==
            A_Err_NONE) {
            *out = static_cast<double>(val.val.one_d);
            ok = true;
            ss->AEGP_DisposeStreamValue(&val);
        }
    }
    ss->AEGP_DisposeStream(stream);
    return ok;
}

// 读 mask 的 Feather 流（TwoD；兼容 OneD 返回到两个轴）。
bool readMaskFeather(const AEGP_StreamSuite6* ss, AEGP_PluginID id, AEGP_MaskRefH mask,
                     const A_Time* time, double* out2) {
    if (!ss || !mask || !out2) return false;
    AEGP_StreamRefH stream = nullptr;
    if (ss->AEGP_GetNewMaskStream(id, mask, AEGP_MaskStream_FEATHER, &stream) != A_Err_NONE || !stream) {
        return false;
    }
    bool ok = false;
    AEGP_StreamType ty = AEGP_StreamType_NO_DATA;
    if (ss->AEGP_GetStreamType(stream, &ty) == A_Err_NONE) {
        AEGP_StreamValue2 val;
        std::memset(&val, 0, sizeof(val));
        if (ss->AEGP_GetNewStreamValue(id, stream, AEGP_LTimeMode_CompTime, time, false, &val) ==
            A_Err_NONE) {
            if (ty == AEGP_StreamType_TwoD) {
                out2[0] = static_cast<double>(val.val.two_d.x);
                out2[1] = static_cast<double>(val.val.two_d.y);
                ok = true;
            } else if (ty == AEGP_StreamType_OneD) {
                out2[0] = out2[1] = static_cast<double>(val.val.one_d);
                ok = true;
            }
            ss->AEGP_DisposeStreamValue(&val);
        }
    }
    ss->AEGP_DisposeStream(stream);
    return ok;
}

bool getMaskOutline(const AEGP_StreamSuite6* ss, AEGP_PluginID id, AEGP_MaskRefH mask,
                    const A_Time* time, AEGP_StreamValue2* outVal) {
    if (!ss || !mask || !outVal) return false;
    AEGP_StreamRefH stream = nullptr;
    if (ss->AEGP_GetNewMaskStream(id, mask, AEGP_MaskStream_OUTLINE, &stream) != A_Err_NONE || !stream) {
        return false;
    }
    bool ok = false;
    AEGP_StreamType ty = AEGP_StreamType_NO_DATA;
    std::memset(outVal, 0, sizeof(*outVal));
    if (ss->AEGP_GetStreamType(stream, &ty) == A_Err_NONE && ty == AEGP_StreamType_MASK &&
        ss->AEGP_GetNewStreamValue(id, stream, AEGP_LTimeMode_CompTime, time, false, outVal) ==
            A_Err_NONE) {
        ok = outVal->val.mask != nullptr;
        if (!ok) ss->AEGP_DisposeStreamValue(outVal);
    }
    ss->AEGP_DisposeStream(stream);
    return ok;
}

void fillByteWorldWhite(PF_EffectWorld* world) {
    if (!world || !world->data || world->width <= 0 || world->height <= 0) return;
    for (A_long y = 0; y < world->height; ++y) {
        unsigned char* row = reinterpret_cast<unsigned char*>(
            reinterpret_cast<unsigned char*>(world->data) +
            static_cast<size_t>(y) * static_cast<size_t>(world->rowbytes));
        std::memset(row, 0xFF, static_cast<size_t>(world->width) * 4);
    }
}

} // namespace

MaskUniforms queryMaskUniforms(PF_InData* in_data, bool wantCoverage) {
    MaskUniforms mu;
    if (!in_data || !in_data->pica_basicP) {
        maskLog("skip", "pica-null");
        return mu;
    }
    SPBasicSuite* pica = in_data->pica_basicP;
    AEGP_PluginID aegpId = 0;
    if (!ensureAegpPluginId(pica, &aegpId)) {
        maskLog("skip", "aegp-id-unavailable");
        return mu;
    }

    SuiteGuard suites(pica);
    const void* su = nullptr;
    if (!suites.acquire(kAEGPPFInterfaceSuite, kAEGPPFInterfaceSuiteVersion1, &su)) {
        maskLog("fail", "pf-suite");
        return mu;
    }
    const AEGP_PFInterfaceSuite1* pf = reinterpret_cast<const AEGP_PFInterfaceSuite1*>(su);

    A_Time compTime = {0, 1};
    if (pf->AEGP_ConvertEffectToCompTime(in_data->effect_ref, in_data->current_time,
                                          in_data->time_scale, &compTime) != A_Err_NONE) {
        maskLog("fail", "comp-time");
        return mu;
    }
    AEGP_LayerH layer = nullptr;
    if (pf->AEGP_GetEffectLayer(in_data->effect_ref, &layer) != A_Err_NONE || !layer) {
        maskLog("fail", "effect-layer");
        return mu;
    }
    if (!suites.acquire(kAEGPMaskSuite, kAEGPMaskSuiteVersion6, &su)) {
        maskLog("fail", "mask-suite");
        return mu;
    }
    const AEGP_MaskSuite6* maskSuite = reinterpret_cast<const AEGP_MaskSuite6*>(su);

    A_long numMasks = 0;
    if (maskSuite->AEGP_GetLayerNumMasks(layer, &numMasks) != A_Err_NONE) {
        maskLog("fail", "num-masks");
        return mu;
    }
    if (numMasks <= 0) return mu;   // 无蒙版：保持默认全零，iMask 侧绑白

    if (!suites.acquire(kAEGPStreamSuite, kAEGPStreamSuiteVersion6, &su)) {
        maskLog("fail", "stream-suite");
        return mu;
    }
    const AEGP_StreamSuite6* streamSuite = reinterpret_cast<const AEGP_StreamSuite6*>(su);
    if (!suites.acquire(kAEGPMaskOutlineSuite, kAEGPMaskOutlineSuiteVersion3, &su)) {
        maskLog("fail", "outline-suite");
        return mu;
    }
    const AEGP_MaskOutlineSuite3* outlineSuite = reinterpret_cast<const AEGP_MaskOutlineSuite3*>(su);

    PF_MaskSuite1* pfMask = nullptr;
    PF_WorldSuite2* worldSuite = nullptr;
    PF_EffectWorld covWorld;
    std::memset(&covWorld, 0, sizeof(covWorld));
    bool covWorldReady = false;
    if (wantCoverage) {
        if (!suites.acquire(kPF_MaskSuite, kPF_MaskSuiteVersion1, &su)) {
            maskLog("coverage", "pf-suite-miss");
            wantCoverage = false;
        } else {
            pfMask = reinterpret_cast<PF_MaskSuite1*>(const_cast<void*>(su));
            const void* worldSu = nullptr;
            if (!suites.acquire(kPFWorldSuite, kPFWorldSuiteVersion2, &worldSu)) {
                maskLog("coverage", "world-suite-miss");
                wantCoverage = false;
            } else {
                worldSuite = reinterpret_cast<PF_WorldSuite2*>(const_cast<void*>(worldSu));
            }
        }
        if (wantCoverage) {
            const A_long cw = in_data->width;
            const A_long ch = in_data->height;
            if (cw <= 0 || ch <= 0) {
                maskLog("coverage", "bad-frame");
                wantCoverage = false;
            } else {
                // 显式 8bit ARGB：每像素 4 字节（A R G B），与写入/读回口径一致。
                const PF_Err wErr = worldSuite->PF_NewWorld(in_data->effect_ref, cw, ch, FALSE,
                                                            PF_PixelFormat_ARGB32, &covWorld);
                PF_PixelFormat actualFormat = PF_PixelFormat_ARGB32;
                const bool formatOk = wErr == PF_Err_NONE && covWorld.data &&
                                      covWorld.width == cw && covWorld.height == ch &&
                                      covWorld.rowbytes >= cw * 4 &&
                                      worldSuite->PF_GetPixelFormat(&covWorld, &actualFormat) == PF_Err_NONE &&
                                      actualFormat == PF_PixelFormat_ARGB32;
                if (formatOk) {
                    covWorldReady = true;
                } else {
                    maskLog("coverage", "new-world-fail");
                    wantCoverage = false;
                    if (covWorld.data) {
                        worldSuite->PF_DisposeWorld(in_data->effect_ref, &covWorld);
                        std::memset(&covWorld, 0, sizeof(covWorld));
                    }
                }
            }
        }
    }
    const size_t covPixels = covWorldReady
        ? static_cast<size_t>(covWorld.width) * static_cast<size_t>(covWorld.height) : 0;
    std::vector<float> acc;
    bool firstCoverageMask = true;
    bool coverageBroken = false;

    int included = 0;
    int activeTotal = 0;
    A_long totalSegs = 0;
    A_long totalVertsKept = 0;
    for (A_long mi = 0; mi < numMasks; ++mi) {
        AEGP_MaskRefH maskRef = nullptr;
        if (maskSuite->AEGP_GetLayerMaskByIndex(layer, mi, &maskRef) != A_Err_NONE || !maskRef) {
            if (wantCoverage) {
                maskLog("coverage", "mask-ref-fail");
                coverageBroken = true;
                acc.clear();
                break;
            }
            continue;
        }
        PF_MaskMode mode = PF_MaskMode_NONE;
        const bool modeOk =
            maskSuite->AEGP_GetMaskMode(maskRef, &mode) == A_Err_NONE;
        if (!modeOk) {
            maskSuite->AEGP_DisposeMask(maskRef);
            if (wantCoverage) {
                maskLog("coverage", "mode-read-fail");
                coverageBroken = true;
                acc.clear();
                break;
            }
            continue;
        }
        if (mode == PF_MaskMode_NONE) {
            maskSuite->AEGP_DisposeMask(maskRef);
            continue;
        }
        ++activeTotal;
        if (included >= kMaxMasks) {
            mu.truncated = 1.0f;
            maskSuite->AEGP_DisposeMask(maskRef);
            continue;
        }
        const int k = included++;
        mu.count = static_cast<float>(included);
        mu.mode[k] = static_cast<float>(static_cast<int>(mode));
        bool coverageReadOk = true;
        A_Boolean inverted = FALSE;
        if (maskSuite->AEGP_GetMaskInvert(maskRef, &inverted) == A_Err_NONE) {
            mu.inverted[k] = inverted ? 1.0f : 0.0f;
        } else {
            coverageReadOk = false;
        }

        double opacityRaw = 100.0;
        double opacityMax = 0.0;
        bool opacityOk = readMaskOneD(streamSuite, aegpId, maskRef, AEGP_MaskStream_OPACITY,
                                      &compTime, &opacityRaw, &opacityMax);
        if (!opacityOk) coverageReadOk = false;
        mu.opacity[k] = opacityOk ? maskOpacityToUnit(opacityRaw, opacityMax) : 1.0f;

        double feather[2] = {0.0, 0.0};
        if (!readMaskFeather(streamSuite, aegpId, maskRef, &compTime, feather)) coverageReadOk = false;
        mu.feather[k * 2 + 0] = static_cast<float>(feather[0]);
        mu.feather[k * 2 + 1] = static_cast<float>(feather[1]);

        double expansion = 0.0;
        if (readMaskOneD(streamSuite, aegpId, maskRef, AEGP_MaskStream_EXPANSION,
                         &compTime, &expansion, nullptr)) {
            mu.expansion[k] = static_cast<float>(expansion);
        }

        AEGP_StreamValue2 outlineVal;
        std::memset(&outlineVal, 0, sizeof(outlineVal));
        bool haveOutline = getMaskOutline(streamSuite, aegpId, maskRef, &compTime, &outlineVal);
        int vertsKept = 0;
        bool closed = false;
        if (!haveOutline) coverageReadOk = false;
        if (haveOutline) {
            AEGP_MaskOutlineValH outline = outlineVal.val.mask;
            A_Boolean open = TRUE;
            if (outlineSuite->AEGP_IsMaskOutlineOpen(outline, &open) == A_Err_NONE) {
                closed = !open;
            } else {
                coverageReadOk = false;
            }
            A_long segs = 0;
            const bool segsOk = outlineSuite->AEGP_GetMaskOutlineNumSegments(outline, &segs) == A_Err_NONE;
            if (!segsOk) coverageReadOk = false;
            if (segsOk && segs > 0) {
                totalSegs += segs;
                A_long totalVerts = segs + (open ? 1 : 0);
                if ((size_t)totalVerts > (size_t)kMaxMaskVertsPerMask) mu.truncated = 1.0f;
                vertsKept = static_cast<int>((std::min)(totalVerts, (A_long)kMaxMaskVertsPerMask));
                for (int vi = 0; vi < vertsKept; ++vi) {
                    AEGP_MaskVertex v;
                    std::memset(&v, 0, sizeof(v));
                    if (outlineSuite->AEGP_GetMaskOutlineVertexInfo(outline, vi, &v) != A_Err_NONE) {
                        vertsKept = vi;
                        coverageReadOk = false;
                        break;
                    }
                    const int viGlobal = k * kMaxMaskVertsPerMask + vi;
                    mu.vertices[viGlobal * 2 + 0] = static_cast<float>(v.x);
                    mu.vertices[viGlobal * 2 + 1] = static_cast<float>(v.y);
                    mu.inTangent[viGlobal * 2 + 0] = static_cast<float>(v.tan_in_x);
                    mu.inTangent[viGlobal * 2 + 1] = static_cast<float>(v.tan_in_y);
                    mu.outTangent[viGlobal * 2 + 0] = static_cast<float>(v.tan_out_x);
                    mu.outTangent[viGlobal * 2 + 1] = static_cast<float>(v.tan_out_y);
                }
                totalVertsKept += vertsKept;
            }
            mu.vertexCount[k] = static_cast<float>(vertsKept);
            mu.closed[k] = closed ? 1.0f : 0.0f;

            if (wantCoverage && !coverageBroken && closed) {
                if (firstCoverageMask) {
                    acc.assign(covPixels, maskAccumulatorInitial(static_cast<int>(mode)));
                }
                fillByteWorldWhite(&covWorld);
                PF_PathOutlinePtr pathPtr = reinterpret_cast<PF_PathOutlinePtr>(outline);
                PF_Rect bbox = {0, 0, 0, 0};
                const PF_Err mErr = pfMask->PF_MaskWorldWithPath(
                    in_data->effect_ref, &pathPtr,
                    static_cast<PF_FpLong>(feather[0]), static_cast<PF_FpLong>(feather[1]),
                    FALSE, 1.0, in_data->quality, &covWorld, &bbox);
                if (mErr != PF_Err_NONE) {
                    maskLog("coverage", "mask-world-with-path-fail");
                    coverageBroken = true;
                    acc.clear();
                } else {
                    const int useMode = firstCoverageMask
                        ? maskFirstMode(static_cast<int>(mode)) : static_cast<int>(mode);
                    const bool inv = mu.inverted[k] > 0.5f;
                    const float op = mu.opacity[k];
                    for (A_long y = 0; y < covWorld.height; ++y) {
                        const unsigned char* row = reinterpret_cast<const unsigned char*>(
                            reinterpret_cast<const unsigned char*>(covWorld.data) +
                            static_cast<size_t>(y) * static_cast<size_t>(covWorld.rowbytes));
                        const size_t rowBase = static_cast<size_t>(y) * static_cast<size_t>(covWorld.width);
                        for (A_long x = 0; x < covWorld.width; ++x) {
                            const float alpha = static_cast<float>(row[x * 4 + 0]) * (1.0f / 255.0f);
                            float c = alpha;
                            if (inv) c = 1.0f - c;
                            c *= op;
                            acc[rowBase + static_cast<size_t>(x)] =
                                combineMaskCoverage(acc[rowBase + static_cast<size_t>(x)], c, useMode);
                        }
                    }
                    firstCoverageMask = false;
                }
            }
            streamSuite->AEGP_DisposeStreamValue(&outlineVal);
        }
        if (wantCoverage && !coverageReadOk && !coverageBroken) {
            maskLog("coverage", "stream-read-fail");
            coverageBroken = true;
            acc.clear();
        }

        maskSuite->AEGP_DisposeMask(maskRef);

        if (included == 1) {
            char detail[320];
            std::snprintf(detail, sizeof(detail),
                          "n=%ld inc=%d trunc=%.0f m0 mode=%.0f inv=%.0f op=%.3f "
                          "opRaw=%.3f opMax=%.3f feather=%.1f,%.1f exp=%.1f verts=%d closed=%.0f segs=%ld t=%.6f",
                          (long)numMasks, included, mu.truncated, mu.mode[0], mu.inverted[0],
                          mu.opacity[0], opacityRaw, opacityMax, mu.feather[0], mu.feather[1], mu.expansion[0],
                          vertsKept, mu.closed[0], (long)totalSegs,
                          static_cast<double>(compTime.value) / static_cast<double>(compTime.scale ? compTime.scale : 1));
            maskLog("query", detail);
        }
    }

    mu.count = static_cast<float>(included);
    if (covWorldReady && worldSuite) {
        worldSuite->PF_DisposeWorld(in_data->effect_ref, &covWorld);
    }
    if (wantCoverage && !coverageBroken && !firstCoverageMask) {
        mu.coverage = std::move(acc);
        mu.coverageW = in_data->width;
        mu.coverageH = in_data->height;
    }
    {
        char detail[200];
        std::snprintf(detail, sizeof(detail),
                      "summary total=%ld inc=%d active=%d trunc=%.0f verts=%ld cov=%d",
                      (long)numMasks, included, activeTotal, mu.truncated, (long)totalVertsKept,
                      wantCoverage && !firstCoverageMask && !coverageBroken ? 1 : 0);
        maskLog("summary", detail);
    }
    return mu;
}

} // namespace host
