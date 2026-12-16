import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const REPO_SPEC_LIMITS = Object.freeze({ singleMaxKb: 4, totalMaxKb: 64 });

const gitWithEnv = (cwd, env, ...args) =>
  execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
export const git = (cwd, ...args) => gitWithEnv(cwd, process.env, ...args);
export function project(base, name, env = process.env) {
  const p = path.join(base, name);
  const template = env.AGENT_TOWER_GIT_TEMPLATE_DIR;
  if (template && fs.existsSync(path.join(template, ".git"))) {
    fs.cpSync(template, p, { recursive: true });
    return p;
  }
  fs.mkdirSync(p);
  gitWithEnv(p, env, "init", "-b", "main");
  gitWithEnv(
    p, env,
    "-c",
    "user.name=AgentTower Test",
    "-c",
    "user.email=test@invalid.local",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  return p;
}
export const offlineCatalog = async () => ({
  providers: [],
  extensionTemplates: [],
});
