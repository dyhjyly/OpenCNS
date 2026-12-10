import { one, query } from '../db/pool.js';
import { log } from '../logger.js';
import { initialAffect, type AffectState } from './engine.js';

/**
 * 情绪状态的存取。
 *
 * 单用户系统，只有一行（key='default'）。状态整个存 jsonb ——
 * 字段以后会加（比如新情绪），不想每次都改表结构。
 */

const KEY = 'default';

export async function loadAffect(): Promise<AffectState> {
  const row = await one<{ state: unknown }>(`select state from affect_state where id = $1`, [KEY]).catch(() => null);
  if (!row || !row.state || typeof row.state !== 'object') {
    const fresh = initialAffect(Date.now());
    await saveAffect(fresh).catch(() => undefined);
    return fresh;
  }
  // 老状态缺字段时用初始值兜住
  return { ...initialAffect(Date.now()), ...(row.state as AffectState) };
}

export async function saveAffect(state: AffectState): Promise<void> {
  await query(
    `insert into affect_state (id, state, updated_at) values ($1, $2::jsonb, now())
     on conflict (id) do update set state = excluded.state, updated_at = now()`,
    [KEY, JSON.stringify(state)],
  ).catch((err) => {
    log.warn('保存情绪状态失败', { error: (err as Error).message });
  });
}
