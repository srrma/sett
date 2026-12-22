import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { ForbiddenPathError } from './guard.js';

/**
 * A request names a scope, never a path. Resolving it once per request from
 * the stack directory is what keeps the file manager inside one game's data
 * folder even if the client lies about where it is.
 */
export type FsScope =
  | { kind: 'game'; gameId: string; stackName?: string }
  | { kind: 'stack'; stackName: string; sub?: string };

export type ScopeRootResolver = (scope: FsScope) => string;

const STACK_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * The root for a game is `<stackDir>/data`, resolved through realpath so a
 * symlinked stack directory cannot move the boundary. A remote agent has no
 * database, so core sends the stack name it already looked up; the name is
 * still only a folder inside the agent's stacks dir, checked by the guard.
 */
export function createScopeRoot(options: {
  stacksDir: string;
  stackForGame: (gameId: string) => { name: string } | null;
}): ScopeRootResolver {
  function rootOf(...parts: string[]): string {
    try {
      return realpathSync(join(options.stacksDir, ...parts));
    } catch {
      throw new ForbiddenPathError('That folder is not on this machine.');
    }
  }
  return (scope) => {
    if (scope.kind === 'game') {
      const known = options.stackForGame(scope.gameId);
      const name = known?.name ?? scope.stackName;
      if (!name || !STACK_NAME.test(name)) {
        throw new ForbiddenPathError('That game is not on this machine.');
      }
      return rootOf(name, 'data');
    }
    if (!STACK_NAME.test(scope.stackName)) throw new ForbiddenPathError();
    const sub = scope.sub ?? '';
    if (sub !== '' && sub !== '.') throw new ForbiddenPathError();
    return rootOf(scope.stackName);
  };
}
