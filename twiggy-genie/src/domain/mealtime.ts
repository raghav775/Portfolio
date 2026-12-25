/** Local time in India, where every Twiggy city is. No weather: nothing here can observe it. */
export function mealTime(at: Date): { local: string; name: string; cuisine: string | null } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const hour = Number(parts.hour);
  const [name, cuisine] =
    hour >= 5 && hour < 11
      ? ['breakfast time', 'South Indian']
      : hour >= 16 && hour < 19
        ? ['snack time', 'Street Food']
        : hour >= 11 && hour < 16
          ? ['lunchtime', null]
          : ['dinner time', null];
  return {
    local: `${parts.weekday} ${parts.hour}:${parts.minute} in India`,
    name: name!,
    cuisine: cuisine!,
  };
}
