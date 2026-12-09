import { readFile } from 'node:fs/promises';

export async function migrationStatements() {
  const names = ['0001_init.sql', '0002_flashcards.sql'];
  const files = await Promise.all(names.map(name => readFile('apps/worker/migrations/' + name, 'utf8')));
  return files.join('\n').split(';').map(sql => sql.trim()).filter(Boolean);
}
