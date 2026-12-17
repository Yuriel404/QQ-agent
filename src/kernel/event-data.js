// 两种 SSE 都允许拆分 UTF-8、注释及多行 data。中途返回时关闭响应体。
export async function* eventData(body, maxBytes = 8 * 1024 * 1024) {
  const decoder = new TextDecoder();
  let pending = '', data = [], bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('事件流超过大小限制');
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (!line && data.length) {
        yield data.join('\n');
        data = [];
      }
    }
  }
}
