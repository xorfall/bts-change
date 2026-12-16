/**
 * Runs the fake remote (Jira under /jira, Bitbucket under /bitbucket) until Ctrl+C.
 *
 *   node --experimental-strip-types tools/fake-remote/cli.ts [--port 8766]
 *   FAKE_REMOTE_FAIL="dev-status=500,bb-raw=503" node --experimental-strip-types tools/fake-remote/cli.ts
 *
 * Prints both base URLs and the token to put into Settings.
 */

import { FAIL_ENV, parseFailSpec, startFakeRemote } from './server.ts';

export const DEFAULT_FAKE_PORT = 8766;

const portFrom = (args: readonly string[]): number => {
  const at = args.findIndex((arg) => arg === '--port' || arg.startsWith('--port='));
  if (at < 0) return DEFAULT_FAKE_PORT;
  const arg = args[at] as string;
  const text = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[at + 1];
  const port = Number(text);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port: "${String(text)}" is not a port number`);
  return port;
};

const main = async (): Promise<void> => {
  const fail = parseFailSpec(process.env[FAIL_ENV]);
  const remote = await startFakeRemote({ port: portFrom(process.argv.slice(2)), fail });
  process.stdout.write([
    'Fake remote is running.',
    `  Issue tracker base URL: ${remote.jiraUrl}`,
    `  Code host base URL:     ${remote.bitbucketUrl}`,
    `  Token (bearer):         ${remote.token}`,
    ...(Object.keys(fail).length ? [`  Injected failures:      ${JSON.stringify(fail)}`] : []),
    'Press Ctrl+C to stop.',
    '',
  ].join('\n'));
  const stop = () => {
    remote.close().then(() => process.exit(0), (error: unknown) => {
      process.stderr.write(`${String(error)}\n`);
      process.exit(1);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
};

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
