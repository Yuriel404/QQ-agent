// 提醒（闹钟/计时）持久化存储。
// 文件：data/reminders.json
// 每条：{ id, chatKey, text, dueAt, createdAt, createdBy, fired }
//
// 设计：模型通过 set_reminder 工具设定 → 这里落盘 → ReminderScheduler 到点触发。
// 落盘是为了重启不丢：进程重启后调度器会重新加载所有未触发的提醒。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

const REMINDER_FILE = path.join(DATA_DIR, 'reminders.json');

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(REMINDER_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.reminders)) return parsed.reminders;
  } catch { /* 新文件 */ }
  return [];
}

function save(reminders) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${REMINDER_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ reminders }, null, 1), 'utf8');
  fs.renameSync(tmp, REMINDER_FILE);
}

export class ReminderStore {
  constructor() {
    this.reminders = load();
  }

  #replace(updated) {
    save(updated);
    this.reminders = updated;
  }

  /** 新增一条提醒。返回该提醒。 */
  add({ chatKey, text, dueAt, createdBy = '' }) {
    const entry = {
      id: `r_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`,
      chatKey: String(chatKey),
      text: String(text ?? '').trim(),
      dueAt: Number(dueAt),
      createdAt: Date.now(),
      createdBy: String(createdBy ?? ''),
      fired: false
    };
    this.#replace([...this.reminders, entry]);
    return entry;
  }

  /** 列出某会话未触发的提醒（按到期时间升序）。 */
  pending(chatKey = null) {
    return this.reminders
      .filter((r) => !r.fired && (!chatKey || r.chatKey === chatKey))
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  /** 取所有到点且未触发的提醒。 */
  due(now = Date.now()) {
    return this.reminders.filter((r) => !r.fired && r.dueAt <= now);
  }

  /** 标记一条提醒已触发（落盘）。 */
  markFired(id) {
    return this.markFiredBatch([id]);
  }

  /** 在执行模型动作前一次性确认本轮已交付的提醒。 */
  markFiredBatch(ids) {
    const selected = new Set(ids);
    const now = Date.now();
    let count = 0;
    const updated = this.reminders.map((r) => {
      if (r.fired || !selected.has(r.id)) return r;
      count++;
      return { ...r, fired: true, firedAt: now };
    });
    if (!count || count !== selected.size) return false;
    this.#replace(updated);
    return true;
  }

  /** 从指定会话取消提醒。管理端可省略 chatKey。 */
  cancel(id, chatKey = null) {
    const remaining = this.reminders.filter((x) => x.fired || x.id !== id || (chatKey !== null && x.chatKey !== chatKey));
    if (remaining.length === this.reminders.length) return false;
    this.#replace(remaining);
    return true;
  }

  /** 清理已触发很久的旧提醒（保留最近 200 条已触发的，防文件无限增长）。 */
  prune() {
    const fired = this.reminders.filter((r) => r.fired).sort((a, b) => (b.firedAt || 0) - (a.firedAt || 0));
    const pending = this.reminders.filter((r) => !r.fired);
    if (fired.length > 200) {
      this.#replace([...pending, ...fired.slice(0, 200)]);
    }
  }
}
