/**
 * Catálogo padrão de missões para ambientes novos (`npm run db:seed-missions`).
 *
 * Regra de reversibilidade:
 *  - `like_10_posts` é reversível (anti-abuso de curtir/descurtir em massa).
 *  - Leitura, sequência e salvos são permanentes: o usuário não perde uma conquista ao
 *    quebrar a sequência ou limpar a pasta Salvos depois de ler.
 */
import type { Tx } from '../types';

export interface DefaultMissionDefinition {
  key: string;
  title: string;
  description: string;
  metricKey: string;
  target: number;
  coinReward: number;
  xpReward: number;
  isReversible: boolean;
}

export const DEFAULT_MISSIONS: readonly DefaultMissionDefinition[] = [
  {
    key: 'read_10_posts',
    title: 'Ler 10 publicações',
    description: 'Leia 10 publicações diferentes para completar esta missão.',
    metricKey: 'total_reads',
    target: 10,
    coinReward: 50,
    xpReward: 0,
    isReversible: false,
  },
  {
    key: 'read_7_days',
    title: 'Missão de frequência',
    description: 'Entre no site e leia pelo menos uma notícia em 7 dias seguidos.',
    metricKey: 'consecutive_reading_days',
    target: 7,
    coinReward: 30,
    xpReward: 0,
    isReversible: false,
  },
  {
    key: 'like_10_posts',
    title: 'Curtir 10 publicações',
    description: 'Curta 10 publicações diferentes para completar esta missão.',
    metricKey: 'total_likes',
    target: 10,
    coinReward: 50,
    xpReward: 0,
    isReversible: true,
  },
  {
    key: 'save_10_posts',
    title: 'Salvar 10 publicações',
    description: 'Salve 10 publicações diferentes na pasta Salvos para completar esta missão.',
    metricKey: 'total_saves',
    target: 10,
    coinReward: 50,
    xpReward: 0,
    isReversible: false,
  },
];

/**
 * Cria as missões padrão ausentes. Missões já existentes não são tocadas, para preservar
 * ajustes feitos pelo admin. Retorna as chaves criadas.
 */
export async function seedDefaultMissions(tx: Tx): Promise<string[]> {
  const existing = await tx.mission.findMany({
    where: { key: { in: DEFAULT_MISSIONS.map((m) => m.key) } },
    select: { key: true },
  });
  const existingKeys = new Set(existing.map((m) => m.key));
  const created: string[] = [];
  for (const mission of DEFAULT_MISSIONS) {
    if (existingKeys.has(mission.key)) continue;
    await tx.mission.upsert({
      where: { key: mission.key },
      create: { ...mission },
      update: {},
    });
    created.push(mission.key);
  }
  return created;
}
