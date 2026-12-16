import { getConfig } from './config.js';
import { registerTool, listTools, getToolAvailability } from './tool-registry.js';
import { err } from './bundled/shared.js';
import { registerBuiltins } from './bundled/index.js';

export function buildToolDefs() {
  registerBuiltins(registerTool);
  return listTools();
}

/** 转成 OpenAI tools 参数格式。 */
export function toOpenAiTools(defs) {
  return defs.map((d) => ({
    type: 'function',
    function: {
      name: d.id || d.name,   // 优先用 id（英文标识），兼容旧版 name 字段
      description: d.description,
      parameters: d.parameters
    }
  }));
}

/** 找到并执行一个工具调用。返回 { content, isError }，content 为 string 或 parts 数组。 */
export async function executeTool(defs, ctx, name, argsJson) {
  // 兼容：name 可能是 id（英文）或 name（中文显示名）
  const def = defs.find((d) => d.id === name || d.name === name);
  if (!def) return { content: `错误：未知工具 ${name}`, isError: true };
  // 模型可能还持有本轮开始时的工具列表。跨会话读取在取数据前复核最新开关。
  if (def.listsMemoryChats) {
    const availability = getToolAvailability(def.id, { toolsCfg: getConfig().tools, runtimeContext: ctx });
    if (!availability.enabled) return err(availability.reason);
  }
  let args = {};
  const raw = argsJson ?? '{}';
  try {
    args = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { content: `错误：工具 ${name} 的参数不是合法 JSON：${String(raw).slice(0, 200)}`, isError: true };
  }
  try {
    return await def.execute(ctx, args ?? {});
  } catch (error) {
    return { content: `错误：${error?.message ?? error}`, isError: true };
  }
}
