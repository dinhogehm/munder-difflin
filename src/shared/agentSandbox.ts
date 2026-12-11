/** The OS sandbox a Claude agent's shell commands run in (macOS Seatbelt,
 *  Linux bubblewrap), as the block written into its per-session settings.
 *
 *  ON (the default): a command may write only inside `writableDirs`; anything
 *  else fails with "Operation not permitted". The network block lets a shell
 *  reach the app's own ports and, on the http hook path, the hook listener.
 *
 *  OFF (config.agentSandbox === false, a person's choice in Settings): no
 *  block is written, so a command can write wherever the user account can,
 *  with no prompt when auto mode is also on. The Edit/Write tools are a
 *  separate layer (`permissions.additionalDirectories`) and are not touched
 *  here. With no writable dirs there was never a block either way. */
export function agentSandboxBlock(
  enabled: boolean,
  writableDirs: readonly string[],
  hookHost?: string
): { sandbox?: { enabled: true; filesystem: { allowWrite: string[] }; network: { allowLocalBinding: true; allowedDomains?: string[] } } } {
  if (!enabled || writableDirs.length === 0) return {};
  return {
    sandbox: {
      enabled: true,
      filesystem: { allowWrite: [...writableDirs] },
      network: { allowLocalBinding: true, ...(hookHost ? { allowedDomains: [hookHost] } : {}) }
    }
  };
}

/** Whether the sandbox is on for a config: on unless a person turned it off. */
export function agentSandboxOn(cfg: { agentSandbox?: boolean } | undefined | null): boolean {
  return cfg?.agentSandbox !== false;
}
