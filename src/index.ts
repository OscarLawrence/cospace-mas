export { MAS } from './main.ts';
export { loadSpace } from './space/loader.ts';

if (import.meta.main) await import('./run.ts');
