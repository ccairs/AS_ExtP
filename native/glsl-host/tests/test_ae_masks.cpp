// aeMasks 纯逻辑层单测：合成公式 + 默认值 + @maskSource / 蒙版内置探测解析。
// AEGP 读取在 aeMasks.cpp（需 AE 运行时）；本文件只覆盖不依赖 SDK 的判据。
#undef NDEBUG
#include <cassert>
#include <cmath>
#include <iostream>
#include "aeMasks.h"
#include "uniformParser.h"

static bool nearf(float a, float b, float eps = 1e-5f) {
    return std::fabs(a - b) <= eps;
}

static void test_mask_defaults_and_layout() {
    host::MaskUniforms m;
    assert(m.count == 0.0f);
    assert(m.truncated == 0.0f);
    assert(m.vertexCount[0] == 0.0f);
    assert(!m.hasCoverage());
    assert(host::kMaxMasks == 4);
    assert(host::kMaxMaskVertsPerMask == 32);
    assert(host::kMaxMaskVerts == 128);
    m.coverageW = 2; m.coverageH = 2;
    m.coverage.assign(3, 0.0f);
    assert(!m.hasCoverage());
    m.coverage.assign(4, 0.0f);
    assert(m.hasCoverage());
    std::cout << "PASS test_mask_defaults_and_layout\n";
}

static void test_mask_modes() {
    assert(host::maskAccumulatorInitial(host::kMaskModeSubtract) == 1.0f);
    assert(host::maskAccumulatorInitial(host::kMaskModeAdd) == 0.0f);
    assert(host::maskAccumulatorInitial(host::kMaskModeDifference) == 0.0f);
    assert(host::maskFirstMode(host::kMaskModeIntersect) == host::kMaskModeAdd);
    assert(host::maskFirstMode(host::kMaskModeDarken) == host::kMaskModeAdd);
    assert(host::maskFirstMode(host::kMaskModeSubtract) == host::kMaskModeSubtract);

    // Add = screen
    assert(nearf(host::combineMaskCoverage(0.0f, 0.5f, host::kMaskModeAdd), 0.5f));
    assert(nearf(host::combineMaskCoverage(0.5f, 0.5f, host::kMaskModeAdd), 0.75f));
    // Subtract / Intersect / Lighten / Darken / Difference
    assert(nearf(host::combineMaskCoverage(0.8f, 0.25f, host::kMaskModeSubtract), 0.6f));
    assert(nearf(host::combineMaskCoverage(0.8f, 0.25f, host::kMaskModeIntersect), 0.2f));
    assert(nearf(host::combineMaskCoverage(0.8f, 0.25f, host::kMaskModeLighten), 0.8f));
    assert(nearf(host::combineMaskCoverage(0.8f, 0.25f, host::kMaskModeDarken), 0.25f));
    assert(nearf(host::combineMaskCoverage(0.8f, 0.25f, host::kMaskModeDifference), 0.55f));
    assert(nearf(host::combineMaskCoverage(0.8f, 0.25f, host::kMaskModeAccum), 1.0f));
    assert(nearf(host::combineMaskCoverage(0.2f, 0.25f, host::kMaskModeAccum), 0.45f));
    // 首条 Subtract：1*(1-c)
    assert(nearf(host::combineMaskCoverage(host::maskAccumulatorInitial(host::kMaskModeSubtract),
                                          0.25f, host::kMaskModeSubtract), 0.75f));
    // 首条 Intersect/Darken 转 Add：0+c
    assert(nearf(host::combineMaskCoverage(0.0f, 0.25f, host::maskFirstMode(host::kMaskModeIntersect)), 0.25f));
    std::cout << "PASS test_mask_modes\n";
}

static void test_mask_opacity_units() {
    // 百分比流：0.5 表示 0.5%（不是 50%），100 表示 100%。
    assert(nearf(host::maskOpacityToUnit(50.0, 100.0), 0.5f));
    assert(nearf(host::maskOpacityToUnit(0.5, 100.0), 0.005f));
    assert(nearf(host::maskOpacityToUnit(0.8, 100.0), 0.008f));
    assert(nearf(host::maskOpacityToUnit(100.0, 100.0), 1.0f));
    // 0..1 流：max=1 时直通。
    assert(nearf(host::maskOpacityToUnit(0.25, 1.0), 0.25f));
    assert(nearf(host::maskOpacityToUnit(0.5, 1.0), 0.5f));
    // 元数据缺失按 AE 百分比流处理；负值/越界/NaN 钳制。
    assert(nearf(host::maskOpacityToUnit(50.0, 0.0), 0.5f));
    assert(host::maskOpacityToUnit(-5.0, 100.0) == 0.0f);
    assert(host::maskOpacityToUnit(200.0, 100.0) == 1.0f);
    assert(host::maskOpacityToUnit(std::nan(""), 100.0) == 0.0f);
    std::cout << "PASS test_mask_opacity_units\n";
}

static void test_mask_directive_and_builtin_detection() {
    assert(glsl::parseMaskSource("// @maskSource\nvoid main(){}"));
    assert(glsl::parseMaskSource(glsl::stripUniformInitializers(
        "// @maskSource\nuniform float uMode = 0.0;\nvec4 mainImage(vec2 uv, float time){return vec4(0.0);}\n")));
    assert(!glsl::parseMaskSource("// no directive\nvoid main(){}"));
    assert(!glsl::parseMaskSource("// @maskSourceX is not a directive?"));
    assert(!glsl::parseMaskSource("// @maskSourc"));
    assert(!glsl::parseMaskSource(""));
    assert(glsl::maskDataNeeded("float m=texture(iMask,uv).r;"));
    assert(glsl::maskDataNeeded("float n=uMaskCount;"));
    assert(!glsl::maskDataNeeded("// no mask builtins\n"));
    assert(glsl::maskCoverageNeeded("texture(iMask,uv)"));
    assert(!glsl::maskCoverageNeeded("uMaskCount"));
    std::cout << "PASS test_mask_directive_and_builtin_detection\n";
}

void runAeMasksTests() {
    test_mask_defaults_and_layout();
    test_mask_modes();
    test_mask_opacity_units();
    test_mask_directive_and_builtin_detection();
}
