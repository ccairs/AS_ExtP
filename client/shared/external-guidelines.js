/**
 * 外部 MCP 调用的共享指引只附加到一个可见工具的描述中。
 * 工具参数与返回值由对应工具的说明和 schema 定义。
 * Node 使用 module.exports，CEP 使用 window.AEExternalGuidelines。
 */

(function (global) {
    'use strict';

    // MCP 客户端可能把 initialize.instructions 合并到每个工具说明。
    // 因此这里只保留跨工具导航和不可由参数 schema 表达的规则，避免把同一长段
    // 服务器说明重复复制到整份 tools/list。工具级细节仍由各工具 description 承载。
    var INSTRUCTIONS = [
        '# AS_ExtP MCP',
        '本服务串行操控 AE，参数契约见工具描述。AE API 不确定先用 queryAeApi；ExtendScript 遵守 ES3 与 matchName。',
        '改工程按 queryProject→queryDetails→executeExtendScript→查询核对。脚本先 get_current_script 读预览区（未读提交被拒），再 submit_script。效果先 get_current_shader 读预览区，再 submit_shader/submit_js_effect；提交后用 getShaderPreview 查看预览图，确认真实渲染结果；AE 渲染前先 shader_library(mode=save) 入库，再用 AS_Effect_Host 挂载。',
        'ComfyUI 用 comfyui_check_status 轮询。RELAY_TIMEOUT、EXT_TIMEOUT、EXT_TASK_PENDING 先查结果，不盲目重试；EXT_TASK_PENDING 用 ext_task_get。',
        '执行前先 memory_search 查经验。记忆只记三类：项目经验、通用经验、用户偏好与纠正；只写已验证事实，不写推测，其余不记。同一主题只 update 不新建；create 前必须 memory_search 查重，写后告知用户。',
        '安全门或编译拒绝按原因修正；信息缺失先问用户，同一错误反复不过就停下，不要盲试。删除类操作按确认结果执行，未获支持时直接拒绝。',
        '状态码：PANEL_OFFLINE=面板未运行；EXTERNAL_MODE_OFF=未授权；ACCESS_DENIED=工具被停用；QUEUE_FULL=队列满。',
        '开工前 get_rule 查用户约定（script/agent/shader 三档都读），有则覆盖默认约定。出片先 guide(\'production\')；写效果先 guide(\'shader\')；建工程先 guide(\'conventions\')；不确定 guide(\'index\')。',
        '本服务自带技能库：Skill 用 skill_manager，不读调用方技能；mcp_* 是网关。'
    ].join('\n');

    function getInstructions() {
        return INSTRUCTIONS;
    }

    var api = { getInstructions: getInstructions, INSTRUCTIONS: INSTRUCTIONS };

    // 双出口：Node（module）与浏览器/CEP（window）
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (typeof global !== 'undefined') {
        global.AEExternalGuidelines = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
