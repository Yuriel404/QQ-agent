'use strict';

let logsRequest = 0;
async function loadLogsPage() {
  const box = $('#logs-page');
  if (!box) return;
  const request = ++logsRequest;
  try {
    const appLogsData = await api('/api/logs?limit=120');
    if (request !== logsRequest || state.tab !== 'logs') return;
    // 应用日志（logger 的内存环形缓冲）
    const appLogs = appLogsData.logs || [];
    const appLogLevel = appLogsData.level || 'info';
    const appLogText = appLogs.map((e) => {
      const t = new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false });
      const lv = String(e.level || 'info').toUpperCase().padEnd(5);
      return `[${t}] [${lv}] [${e.module || '-'}] ${e.text}`;
    }).join('\n') || '暂无日志';
    const previous = box.querySelector('#app-logs-view');
    if (previous) {
      const follow = previous.scrollHeight - previous.scrollTop - previous.clientHeight < 40;
      previous.textContent = appLogText;
      if (follow) previous.scrollTop = previous.scrollHeight;
      return;
    }
    box.innerHTML = `<div class="logs-page-card">
        <div class="sl-log-block sl-app-logs">
          <div class="hint sl-log-head">
            <span>应用日志（最多 120 条，同时落盘到 data/logs/）</span>
            <label class="sl-log-level">
              <span class="muted">落盘级别</span>
              <select id="app-log-level" title="低于该级别的日志不写入磁盘">
                ${['debug', 'info', 'warn', 'error'].map((v) =>
                  `<option value="${v}" ${appLogLevel === v ? 'selected' : ''}>${v}</option>`).join('')}
              </select>
            </label>
            <button class="btn btn-small" id="app-logs-refresh-btn" title="重新拉取最近日志">刷新</button>
          </div>
          <pre class="logs-view" id="app-logs-view">${esc(appLogText)}</pre>
        </div>
      </div>`;
    const newAppPre = box.querySelector('#app-logs-view');
    if (newAppPre) newAppPre.scrollTop = newAppPre.scrollHeight;
    // ── 应用日志：级别切换 + 手动刷新 ──
    if (typeof enhanceConcept2UI === 'function') enhanceConcept2UI(box);
    const appLevelSel = $('#app-log-level');
    if (appLevelSel) {
      appLevelSel.addEventListener('change', async () => {
        try {
          const r = await api('/api/logs/level', { method: 'POST', body: JSON.stringify({ level: appLevelSel.value }) });
          if (r && r.level) appLevelSel.value = r.level;
        } catch (e) {
          alert(`设置日志级别失败：${e.message}`);
        }
      });
    }
    const appLogsRefreshBtn = $('#app-logs-refresh-btn');
    if (appLogsRefreshBtn) appLogsRefreshBtn.addEventListener('click', () => loadLogsPage());
  } catch (error) {
    if (request === logsRequest) box.textContent = '读取日志失败：' + error.message;
  }
}
