// Loaded before every test file: the waits between SportyBet retries are real
// seconds in the app and nothing here.
import { LIST_RETRY } from '../worker.js';

LIST_RETRY.waits = [0, 0, 0];
