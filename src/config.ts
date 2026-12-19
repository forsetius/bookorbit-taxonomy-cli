import { loadEnvFile } from 'node:process';
import { z } from 'zod';

const configSchema = z.object({
  BOOKORBIT_BASE_URL: z.url({ protocol: /^https?$/ }),
  BOOKORBIT_API_KEY: z.string().regex(/^[!-~]+$/),
});

export function loadConfig() {
  try {
    loadEnvFile();
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw new Error('Unable to load .env');
    }
  }

  const parsed = configSchema.safeParse(process.env);
  if (!parsed.success) {
    const variables = parsed.error.issues.map((issue) => issue.path.join('.'));
    throw new Error(`Invalid or missing configuration: ${variables.join(', ')}`);
  }

  const url = new URL(parsed.data.BOOKORBIT_BASE_URL);
  if (!['/', '/api/v1', '/api/v1/'].includes(url.pathname) || url.username || url.password || url.search || url.hash) {
    throw new Error('BOOKORBIT_BASE_URL must be an HTTP(S) origin, optionally followed by /api/v1');
  }
  return { origin: url.origin, apiKey: parsed.data.BOOKORBIT_API_KEY };
}
