/** Serves the built web app on the fixture catalog, with order progress sped up. */
import { startServer } from '../helpers.js';

const s = await startServer({ PORT: '4180', LIFECYCLE_SPEED: '400' });
console.log(`ready on ${s.url}`);
process.on('SIGTERM', () => void s.stop().then(() => process.exit(0)));
