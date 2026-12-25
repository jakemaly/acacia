export function physicsEveryMillisecond(
  bot: { emit(event: "physicsTick"): unknown },
  beforeTick: () => void = () => {},
): Disposable {
  const timer = setInterval(() => {
    beforeTick();
    bot.emit("physicsTick");
  }, 1);
  return { [Symbol.dispose]: () => clearInterval(timer) };
}
