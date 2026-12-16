import { setup as send } from './send.js';
import { setup as stickers } from './stickers.js';
import { setup as query } from './query.js';
import { setup as media } from './media.js';
import { setup as memory } from './memory.js';
import { setup as system } from './system.js';
import { setup as web } from './web.js';

export function registerBuiltins(registerTool) {
  for (const setup of [send, stickers, query, media, memory, system, web]) setup(registerTool);
}
