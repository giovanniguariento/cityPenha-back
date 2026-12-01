-- add_user_highest_level_number
-- High-water mark de nível: o nível exibido é max(highest_level_number, nível elegível hoje).

ALTER TABLE `users` ADD COLUMN `highest_level_number` INT NOT NULL DEFAULT 0;

-- Backfill 1: maior LEVEL_UP:<n> já pago no ledger.
UPDATE `users` u
SET u.`highest_level_number` = GREATEST(u.`highest_level_number`, COALESCE((
  SELECT MAX(CAST(SUBSTRING(rl.`source`, 10) AS UNSIGNED))
  FROM `reward_ledger` rl
  WHERE rl.`userId` = u.`id`
    AND LEFT(rl.`source`, 9) = 'LEVEL_UP:'
    AND rl.`reason` = 'granted'
), 0));

-- Backfill 2: elegibilidade atual (mesma regra sequencial de pickCurrentLevel), cobrindo
-- níveis sem recompensa, que nunca geram linha no ledger.
UPDATE `users` u
SET u.`highest_level_number` = GREATEST(u.`highest_level_number`, COALESCE((
  SELECT MAX(l.`levelNumber`)
  FROM `levels` l
  WHERE NOT EXISTS (
    SELECT 1
    FROM `levels` l2
    WHERE l2.`levelNumber` <= l.`levelNumber`
      AND (
        l2.`minXp` > u.`xp`
        OR l2.`minCompletedMissions` > (
          SELECT COUNT(*)
          FROM `user_missions` um
          WHERE um.`userId` = u.`id` AND um.`completed` = 1
        )
      )
  )
), 0));
