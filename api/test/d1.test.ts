import { afterAll, describe } from 'vitest';
import { D1TableStore } from '../src/lib/store/d1';
import { startMiniflare } from './miniflare';
import { defineApiSuite } from './suite';

const env = await startMiniflare();
afterAll(() => env.mf.dispose());

describe('D1 ストア（Miniflare）', () =>
  defineApiSuite(async () => {
    await env.wipe();
    return new D1TableStore(env.db);
  }));
