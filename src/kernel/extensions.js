import { loadPlugins, watchPlugins } from '../plugin-loader.js';
import { skillManager } from '../skills/manager.js';
import { getConfig } from '../config.js';

// 手动刷新和文件变化共用一条队列，停止后不再创建 watcher。
export function createExtensions({ log, emit, orchestrator }) {
  let pluginWatcher;
  let closed = false;
  let pending = Promise.resolve();
  const previousLog = skillManager.log;

  function reload(options) {
    const next = pending.then(() => scan(options));
    pending = next.catch(() => {});
    return next;
  }

  async function scan({ reason = 'manual' } = {}) {
    if (closed) throw new Error("扩展服务已停止");
    const result = await loadPlugins({ log });
    if (closed) return result;
    for (const st of skillManager.list()) {
      if (st.enabled && st.loaded) {
        try { skillManager.activate(st.id); } catch (error) { log(`[skill] 激活 ${st.id} 失败：${error?.message ?? error}`); }
      }
    }
    try { orchestrator.refreshToolDefs(); } catch { /* 刷新失败不影响主流程 */ }

    // watcher 自愈：fs.watch 监听的目录被删除再重建后收不到任何事件，
    // 这里关掉旧的重新建。热重载关闭时保持关闭（尊重用户配置）。
    const hotReloadOn = process.env.QQ_AGENT_DEV === '1'
      || getConfig().extensions?.hotReload !== false;
    try { pluginWatcher?.close?.(); } catch { /* ignore */ }
    pluginWatcher = null;
    if (hotReloadOn) pluginWatcher = watchPlugins({ log, reload: () => reload({ reason: 'watch' }) });

    if (reason !== 'boot') {
      log(`[skill] 重扫完成（${reason}）：${result.loaded.length} 成功，${result.failed.length} 失败`
        + (result.pruned?.length ? `，卸载 ${result.pruned.length} 个已删除的 Skill` : ''));
      emit('status', { configUpdated: true });
    }
    return result;
  }

  async function close() {
    closed = true;
    pluginWatcher?.close();
    await pending;
    skillManager.pruneMissing([], { reason: 'shutdown' });
    skillManager.setLog(previousLog);
  }

  return { reload, close, get watching() { return Boolean(pluginWatcher); } };
}
