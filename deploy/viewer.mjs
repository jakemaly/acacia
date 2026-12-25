import startViewer from 'prismarine-viewer/lib/mineflayer.js';

export function attachViewer(bot) {
  const prefix = process.env.MINE_AI_VIEWER_PREFIX ?? '';
  startViewer(bot, { firstPerson: true, port: 3000, viewDistance: 4, prefix });
  return () => bot.viewer?.close();
}
