-- mission_reversibility_defaults
-- Streak e "salvos" passam a ser conquistas permanentes: quebrar a sequência ou limpar a pasta
-- Salvos não estorna mais moedas/XP. `like_10_posts` continua reversível (anti-abuso de
-- curtir/descurtir em massa) e não é alterada aqui.

UPDATE `missions` SET `isReversible` = 0 WHERE `key` IN ('read_7_days', 'save_10_posts');
