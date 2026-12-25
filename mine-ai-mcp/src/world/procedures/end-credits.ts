import type { Bot } from "mineflayer";

const attached = new WeakSet<Bot>();

export function acknowledgeEndCredits(bot: Bot): void {
  if (attached.has(bot)) return;
  attached.add(bot);
  const receive = (packet: { reason: number | string; gameMode: number }) => {
    if ((packet.reason === 4 || packet.reason === "win_game") && packet.gameMode === 0)
      bot._client.write("client_command", bot.supportFeature("respawnIsPayload") ? { payload: 0 } : { actionId: 0 });
  };
  bot._client.on("game_state_change", receive);
  bot.once("end", () => {
    bot._client.off("game_state_change", receive);
    attached.delete(bot);
  });
}
