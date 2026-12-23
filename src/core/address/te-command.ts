/**
 * TE-0880: one printed `te` command that names its workspace. A machine
 * with several registered workspaces refuses an item command without --ws,
 * so every command a message tells someone to run is built here — copied
 * as printed, it reaches the right workspace.
 */
export function teCommand(command: string, workspace: string): string {
  return `te ${command} --ws ${shellWord(workspace)}`;
}

/** Quote a value for a POSIX shell only when it needs quotes. */
function shellWord(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}
