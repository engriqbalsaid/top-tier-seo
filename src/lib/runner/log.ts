// JSON-lines logging for cron output. Never pass secrets to these functions.
export type LogFn = (event: string, data?: Record<string, unknown>) => void;

export const jsonLog: LogFn = (event, data = {}) => {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + "\n");
};
