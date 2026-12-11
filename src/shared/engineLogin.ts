/** Engines and their sign in from Apps → AI providers (main/providerLogin.ts). Types only. */
import type { AgentProvider } from './agentProvider';
import type { LoginPrompt } from './cliLogin';

export interface EngineRow {
  provider: AgentProvider;
  name: string;
  installed: boolean;
  signedIn: 'signed-in' | 'signed-out' | 'unknown';
  /** The CLI has a login command the app can run. */
  canSignIn: boolean;
}

export interface EngineLoginState {
  provider: AgentProvider;
  phase: 'running' | 'success' | 'failure' | 'ended';
  prompt: LoginPrompt | null;
  /** The last lines the CLI printed, ANSI gone. */
  tail: string;
}
