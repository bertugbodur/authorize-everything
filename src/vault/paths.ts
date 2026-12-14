import { homedir } from "node:os";
import { join } from "node:path";

/** Folder for non-secret metadata (and the opt-in insecure file store). Override with AE_HOME. */
export function aeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AE_HOME && env.AE_HOME.length > 0 ? env.AE_HOME : join(homedir(), ".config", "authorize-everything");
}
