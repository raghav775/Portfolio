/** Prints a conversation against the fixture server: `npx tsx tests/transcript.ts '{"diet":"veg"}' "msg" "msg"`. */
import { startServer } from './helpers.js';

const [profile = '{}', ...lines] = process.argv.slice(2);
const s = await startServer();
const u = await s.chat(await s.evalToken(JSON.parse(profile)));
for (const line of lines) {
  const r = await u.say(line);
  console.log(
    `\n>>> ${line}\n[${r.meta.tools.map((t: { name: string; ok: boolean }) => t.name + (t.ok ? '' : '!')).join(' -> ')}]\n${r.reply}`,
  );
}
await s.stop();
