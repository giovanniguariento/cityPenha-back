/**
 * Creates the default mission catalog (read_10_posts, read_7_days, like_10_posts, save_10_posts)
 * when missing. Existing missions are left untouched.
 *
 * Usage:
 *   npm run db:seed-missions
 */

import { prisma } from '../src/lib/prisma';
import { seedDefaultMissions } from '../src/services/gamification/defaults/defaultMissions';

async function main(): Promise<void> {
  const created = await seedDefaultMissions(prisma);
  console.log(
    created.length > 0
      ? `Created missions: ${created.join(', ')}`
      : 'Default missions already present; nothing to do.'
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
