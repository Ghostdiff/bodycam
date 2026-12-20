/**
 * Shell lines an agent's own harness runs around each command (not what the agent asked
 * for). Claude Code, for example, wraps each command in a snapshot of the user's shell.
 */
const WRAPPER_COMMANDS = [
  /^\\builtin /,
  /^SNAPSHOT_FILE=\S*\s*$/,
  /^source "?[^"\s]*\/\.(zshrc|bashrc|zprofile|bash_profile|profile)"?( < \/dev\/null)?$/,
  /^(true|:)$/,
];

/** Programs the harness starts for itself, e.g. Claude Code's locked-down git status checks. */
const HARNESS_PROCESSES = [/^git (-c \S+ )*-c (core\.hooksPath=\/dev\/null|core\.askPass=)/];

export const isWrapperCommand = (text: string) => WRAPPER_COMMANDS.some((p) => p.test(text.trim()));
export const isHarnessProcess = (text: string) =>
  HARNESS_PROCESSES.some((p) => p.test(text.trim()));
