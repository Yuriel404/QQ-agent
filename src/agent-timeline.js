// Internal history is not a QQ message. Never serialize prompts, model drafts,
// credentials, whole scripts or arbitrary tool payloads back into later prompts.
import { formatShortTime } from './util.js';

function brief(value, max = 90) {
  return String(value ?? '').replace(/[\s\x00-\x1f]+/g, ' ').trim()
    .replace(/https?:\/\/\S+|(?:bearer|password|token|api[_-]?key|secret)[ :=]+\S+|(?:sk-|ghp_|tvly-)[\w-]+|[\w+/=-]{36,}/gi, '[隐藏]')
    .slice(0, max);
}

export function redactResult(text) {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[隐藏]')
    .replace(/(?:bearer\s+|(?:password|token|api[_-]?key|secret)\\?["']?\s*[:=]\s*\\?["']?)[^\s"'\\,;]+|(?:sk-|ghp_|tvly-)[\w-]+/gi, '[隐藏]');
}

function parsed(text) {
  try { return JSON.parse(text); } catch { return null; }
}

export function action(name, args, sandbox = false) {
  const tool = String(name).replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 80);
  let detail = '';
  if (sandbox && tool.endsWith('_exec')) {
    const files = String(args?.script || '').match(/(?:\/work\/)?[\w.-]+\.(?:py|cs|txt|js|json|csv|rs|cpp|md|sh|pdf|png)\b/gi);
    detail = [...new Set(files)].slice(0, 4).join('、');
  } else if (['web_search','search_images'].includes(tool)) {
    detail = args?.query;
  } else if (tool === 'web_fetch') {
    try { detail = new URL(args?.url).hostname; } catch { /* malformed URL */ }
  } else if (tool === 'set_reminder') {
    detail = args?.text;
  } else if (tool === 'cancel_reminder') {
    detail = args?.id;
  } else if (['read_forward','read_video','get_message_images'].includes(tool)) {
    detail = args?.messageId;
  }
  return [tool, brief(detail)].filter(Boolean).join(' · ');
}

export function outcome(name, content, result, sandbox = false) {
  if (result.partialFailure) return '部分失败';
  if (!sandbox && !['set_reminder','web_search','web_fetch','send_message','send_to'].includes(name)) {
    return result.isError ? '失败' : '完成';
  }
  const data = parsed(sandbox ? content.slice(content.indexOf('\n') + 1) : content);
  if (sandbox && ['timeout','output_limit'].includes(data?.error)) {
    return data.error === 'timeout' ? '执行超时' : '输出超限';
  }
  if (result.isError) {
    if (sandbox && content.includes('本次未执行')) return '忙，本次未执行';
    if (sandbox && content.includes('执行结果未知')) return '请求超时，执行结果未知';
    if (Number.isInteger(data?.exitCode)) return '失败，退出码 ' + data.exitCode;
    return '失败';
  }
  if (sandbox && data?.containerReset && !Number.isInteger(data.exitCode)) {
    return data.workspaceReset ? '工作区已重置' : '容器已重置，工作文件保留';
  }
  if (sandbox && Number.isInteger(data?.exitCode)) {
    const output = brief(data.output);
    return '退出码 ' + data.exitCode + (output ? '，输出摘录 ' + JSON.stringify(output) : '');
  }
  if (name === 'set_reminder' && data?.set && Number.isFinite(data.dueAt)) return '已设置 ' + brief(data.id) + '，到期 ' + formatShortTime(data.dueAt);
  if (name === 'web_search' && Array.isArray(data?.results)) {
    const title = brief(data.results[0]?.title, 60);
    return '返回 ' + data.results.length + ' 项' + (title ? '，首项 ' + JSON.stringify(title) : '');
  }
  if (name === 'web_fetch' && Number.isInteger(data?.statusCode)) return 'HTTP ' + data.statusCode;
  if (['send_message','send_to'].includes(name) && Number.isInteger(data?.sent)) return '已发送 ' + data.sent + ' 条';
  return '完成';
}

export function record(session, kind, text, sandboxTool) {
  (session.events ??= []).push({ ts: Date.now(), kind, text: brief(text, 240),
    ...(sandboxTool ? {sandboxTool} : {}) });
}

// Apply the same live sandbox grant to summaries and full results. Older
// timeline entries only carried the tool name in their formatted label.
export function visibleEvents(events, tools) {
  const allowed = new Set(tools.filter(t=>t.sandbox && t.authorized?.()).map(t=>t.id));
  return events.filter(e => {
    const name = e.sandboxTool || e.text?.match(/\b(mcp_[\w-]+_(?:exec|reset|zipline_upload)|zipline__upload)\b/)?.[1];
    if (name) return allowed.has(name);
    return !e.operationId && !['background','ready'].includes(e.kind);
  });
}

const endings = { done:'会话结束', noreply:'未发言，结束', error:'会话出错', aborted:'会话中止' };

// Old sessions have no per-tool timestamps. Keep their original order and
// explicitly label the end-time approximation instead of fabricating timestamps.
export function eventsFor(session) {
  const events = Array.isArray(session.events) ? [...session.events] : [];
  if (!events.length && session.endedAt) {
    for (const row of Array.isArray(session.messages) ? session.messages : []) {
      const call = row?.toolCall;
      if (call) events.push({ ts:session.endedAt, kind:'legacy',
        text:'旧记录（按结束时间）' + action(call.name, call.args) + ' · ' + outcome(call.name, call.result, call) });
    }
  }
  if (session.endedAt && events.length) {
    events.push({ ts:session.endedAt, kind:'end', text:endings[session.status] || '会话结束' });
  }
  const source = Array.isArray(session.trigger)
    ? session.trigger.map(m => m?.mid).filter(mid => /^-?\d+$/.test(String(mid))).slice(-8) : [];
  return events.map((e,i) => ({ ...e, sessionId:session.id, seq:i, agentEvent:true,
    ...((e.operationId || ['background','ready'].includes(e.kind)) && source.length ? {source} : {}) }));
}

export function mergeTimeline(messages, events) {
  return [...messages, ...events].sort((a,b) => a.ts - b.ts);
}

export function eventLine(e) {
  const ref = e.operationId ? ' · operationId=' + e.operationId : '';
  const source = e.source?.length ? ' · 源消息 #' + e.source.join(' #') : '';
  return `[${formatShortTime(e.ts)}] [我的操作 ${e.sessionId.slice(-8)}${ref}${source}] ${e.text}`;
}

// Keep chat pagination and cache anchors based on real QQ messages only.
export function promptEvents(events) {
  const active = new Map();
  for (const e of events) {
    if (['end','result','retry'].includes(e.kind)) active.delete(e.sessionId);
    else if (['background','ready'].includes(e.kind)) active.set(e.sessionId, e);
  }
  const recent = events.filter(e => {
    if (['background','ready'].includes(e.kind)) return active.get(e.sessionId) === e;
    if (e.kind === 'start') return e.text !== '收到消息，开始处理';
    if (e.kind === 'result' && e.text === 'finish · 完成') return false;
    return !['model','call'].includes(e.kind);
  }).slice(-20);
  return [...new Set([...active.values(), ...recent])].sort((a,b) => a.ts - b.ts);
}
