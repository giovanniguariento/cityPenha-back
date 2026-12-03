-- Align seeded default mission titles/descriptions with pt-BR catalog copy.
-- Only rewrites known English defaults; admin-customized text is left alone.

UPDATE `missions`
SET
  `title` = 'Ler 10 publicações',
  `description` = 'Leia 10 publicações diferentes para completar esta missão.'
WHERE `key` = 'read_10_posts'
  AND (
    `title` = 'Read 10 posts'
    OR `description` = 'Read 10 different posts to complete this mission.'
  );
