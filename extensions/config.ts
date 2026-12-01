import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const DEFAULT_CONFIG = { emitEvents: true, showWidget: true, debugLogging: false };
type ActivityConfig = Readonly<typeof DEFAULT_CONFIG>;

export function loadConfig(reportError: (line: string) => void): ActivityConfig {
  const path = join(getAgentDir(), "extensions", "pi-aft-bash-activity", "config.json");
  function invalid(reason: string): ActivityConfig {
    reportError(`Invalid configuration at ${path}: ${reason}. Using defaults.`);
    return DEFAULT_CONFIG;
  }

  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unavailable";
    if (code === "ENOENT") return DEFAULT_CONFIG;
    const name = error instanceof Error ? error.name : "unavailable";
    return invalid(`could not read file (error=${name} code=${code})`);
  }

  let values: unknown;
  try {
    values = JSON.parse(source);
  } catch {
    return invalid("invalid JSON");
  }
  if (!values || typeof values !== "object" || Array.isArray(values)) return invalid("expected a JSON object");

  const config = { ...DEFAULT_CONFIG };
  for (const [key, value] of Object.entries(values)) {
    if (key !== "emitEvents" && key !== "showWidget" && key !== "debugLogging") return invalid(`unknown option ${JSON.stringify(key)}`);
    if (typeof value !== "boolean") return invalid(`${key} must be a boolean`);
    config[key] = value;
  }
  return config;
}
