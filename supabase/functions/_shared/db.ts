import { requestSignal, type RequestBudget } from './deadline.ts';

export type Rpc = <T>(name: string, args: Record<string, unknown>, budget?: RequestBudget) => Promise<T>;
export interface DbEnv {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function database(env: DbEnv, accessToken?: string): Rpc {
  return async (name, args, budget) => {
    const signal = requestSignal(12000, budget?.deadline, budget?.signal);
    const key = env.SUPABASE_SERVICE_ROLE_KEY;
    const response = await fetch(env.SUPABASE_URL + '/rest/v1/rpc/' + name, {
      method: 'POST',
      headers: {
        apikey: key,
        authorization: 'Bearer ' + (accessToken ?? key),
        'content-type': 'application/json',
      },
      body: JSON.stringify(args),
      signal,
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      signal.throwIfAborted();
      if (/^PT(400|401|404|409|410|429)$/.test(problem.code)) {
        throw new HttpError(Number(problem.code.slice(2)), problem.message);
      }
      throw new HttpError(503, 'database_unavailable');
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  };
}
