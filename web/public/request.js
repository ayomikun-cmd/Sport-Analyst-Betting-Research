/* Sport Analyst — asking the server for something (client)
 *
 * A phone network can take a request and never answer it. So a read gives up
 * after a while and says so, in place of a page that looks busy for ever. What
 * is sent (a build, a question) may rightly take longer, and has no limit. */

const PATIENCE = 45_000;
export const NO_ANSWER = 'No answer from the server. Check your connection and try again, or switch network.';

export async function request(path, options) {
  const reading = !options?.method || options.method === 'GET';
  const settings = reading && !options?.signal ? { ...options, signal: AbortSignal.timeout(PATIENCE) } : options;
  let res;
  let data;
  try {
    res = await fetch(path, settings);
    data = await res.json().catch((error) => {
      if (error.name === 'TimeoutError') throw error;
      return {};
    });
  } catch (error) {
    // Stopped on purpose, by whoever asked.
    if (error.name === 'AbortError') throw error;
    throw new Error(NO_ANSWER, { cause: error });
  }
  if (!res.ok) throw new Error(data.error || data.detail || `HTTP ${res.status}`);
  return data;
}

/** Asks with a body when there is one, and reads when there is not. */
export const requestJson = (path, body) =>
  request(
    path,
    body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined,
  );
