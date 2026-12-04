import type { ViewFile } from "./model.js";

/**
 * The files a project rarely decides anything in, by name: lockfiles, config, dotfiles, version
 * and licence files, and dependency or build folders.
 */
export function isNoiseFile(path: string): boolean {
  const name = path.split("/").pop() ?? path;
  return (
    /(^|\/)(node_modules|dist|build|out|coverage|vendor)\//.test(path) ||
    path.split("/").some((part) => part.startsWith(".")) ||
    /\.(json|jsonc|ya?ml|toml|ini|lock|env|cfg|conf)$/i.test(name) ||
    /^(VERSION|LICEN[CS]E(\..*)?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i.test(name)
  );
}

/** The files the Graph view offers: every recorded file that is not noise by name. */
export function graphFiles(files: readonly ViewFile[]): ViewFile[] {
  return files.filter((file) => !isNoiseFile(file.path));
}
