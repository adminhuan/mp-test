import { createHash } from 'crypto';
import { resolve } from 'path';

export function projectKey(targetDir) {
  return createHash('sha256').update(String(targetDir || '')).digest('hex').slice(0, 24);
}

export function findRegisteredSession(sessions = [], inputPath = '') {
  const target = resolve(String(inputPath || '.'));
  const exact = sessions.find((session) => session.targetDir === target || session.projectRoot === target);
  if (exact) return exact;

  const candidates = sessions.filter((session) => {
    const sessionTarget = String(session.targetDir || '');
    const sessionRoot = String(session.projectRoot || '');
    return (
      (sessionTarget && sessionTarget.startsWith(`${target}/`)) ||
      (sessionRoot && sessionRoot.startsWith(`${target}/`)) ||
      (sessionRoot && target.startsWith(`${sessionRoot}/`))
    );
  });
  return candidates.length === 1 ? candidates[0] : null;
}
