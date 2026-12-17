import { eventData } from './event-data.js';

// 只预览送到 QQ 的消息正文，其他工具参数和内部推理不进入预览事件。
function publicPreview(message, calls) {
  if (message.content) return message.content.slice(-1500);
  for (const call of calls.values()) {
    if (call.function.name !== 'send_message') continue;
    const match = /"messages"\s*:\s*\[?\s*"((?:[^"\\]|\\.)*)/.exec(call.function.arguments);
    if (match) {
      try { return JSON.parse('"' + match[1] + '"').slice(-1500); } catch { return ''; }
    }
  }
  return '';
}

export async function readCompletion(body, onDelta) {
  const message = { role: 'assistant', content: null };
  const calls = new Map();
  let finish, model, usage, lastPreview = 0;
  for await (const frame of eventData(body)) {
    if (frame.trim() === '[DONE]') break;
    if (!frame.trim()) continue;
    let packet;
    try { packet = JSON.parse(frame); } catch { throw new Error('模型流式数据格式异常'); }
    if (packet.error) throw new Error('模型在生成过程中返回错误');
    model ||= packet.model;
    usage = packet.usage ?? usage;
    const choice = packet.choices?.find(c => !c.index);
    if (!choice) continue;
    const delta = choice.delta ?? choice.message ?? {};
    if (typeof delta.content === 'string') message.content = (message.content || '') + delta.content;
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string') message.reasoning_content = (message.reasoning_content || '') + reasoning;
    for (const part of delta.tool_calls ?? []) {
      const i = part.index ?? 0;
      if (!Number.isInteger(i) || i < 0 || i >= 128) throw new Error('流式工具序号无效');
      const call = calls.get(i) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      call.id += part.id ?? '';
      call.function.name += part.function?.name ?? '';
      call.function.arguments += part.function?.arguments ?? '';
      calls.set(i, call);
    }
    if (delta.content || reasoning || delta.tool_calls?.length) {
      if (Date.now() - lastPreview >= 150) {
        lastPreview = Date.now();
        onDelta({ text: publicPreview(message, calls), toolCount: calls.size });
      }
    }
    finish = choice.finish_reason ?? finish;
  }
  if (!finish) throw new Error('模型流式响应中断，未收到结束标记');
  if (calls.size) {
    if (finish !== 'tool_calls' && finish !== 'stop') throw new Error('工具调用未完整生成');
    message.tool_calls = [...calls.keys()].sort((a,b) => a-b).map(i => calls.get(i));
    for (const call of message.tool_calls) {
      if (!call.id || !call.function.name) throw new Error('流式工具调用缺少标识');
      try { JSON.parse(call.function.arguments); } catch { throw new Error('流式工具参数不完整'); }
    }
  }
  return { model, usage, choices: [{ message, finish_reason: finish }] };
}
