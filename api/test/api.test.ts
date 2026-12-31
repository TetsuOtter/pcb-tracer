import { MemoryTableStore } from '../src/lib/store/memory';
import { defineApiSuite } from './suite';

defineApiSuite(() => new MemoryTableStore());
