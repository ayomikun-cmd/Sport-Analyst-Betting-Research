// Loaded before every test file: the waits between SportyBet retries are real
// seconds in the app and nothing here.
import { LIST_RETRY, PAUSES, TREE_READS } from '../worker.js';

LIST_RETRY.waits = [0];
Object.assign(TREE_READS, { forMs: 60, pauseMs: 1 });
Object.assign(PAUSES, { reprice: 0, resultDays: 0 });
