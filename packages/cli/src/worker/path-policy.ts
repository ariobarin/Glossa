import { lstat, open, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkerError } from "./errors.js";

export function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function accountHomeDirectory(): string {
  try {
    return os.userInfo().homedir;
  } catch {
    return os.homedir();
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

// Folds names a filesystem may treat as equal: letter case, NTFS stream
// suffixes, Windows trailing dots and spaces, and characters HFS+ ignores.
function foldFileName(name: string): string {
  return name
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .replace(/:.*$/s, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();
}

// Git accepts any directory with a valid HEAD, not only one named ".git".
async function isGitDirectory(directory: string): Promise<boolean> {
  const head = path.join(directory, "HEAD");
  try {
    const headStat = await lstat(head);
    if (headStat.isSymbolicLink()) return true;
    if (!headStat.isFile()) return false;
    const handle = await open(head);
    try {
      // Git itself reads no more than this.
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
      return /^(?:ref:\s*refs\/|[0-9a-f]{40})/i.test(
        buffer.toString("latin1", 0, bytesRead),
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function gitMetadataError(): WorkerError {
  return new WorkerError("git_metadata_refused");
}

export function validateRelativePath(value: string): string {
  if (value.includes("\0")) {
    throw new WorkerError("invalid_path", "Paths cannot contain null bytes.");
  }
  const explicitNativePosixPath =
    process.platform !== "win32" && value.startsWith("./");
  if (
    path.isAbsolute(value) ||
    path.posix.isAbsolute(value) ||
    (!explicitNativePosixPath && path.win32.isAbsolute(value))
  ) {
    throw new WorkerError("absolute_path", "Absolute paths are not allowed.");
  }
  const segments = explicitNativePosixPath
    ? value.split(/\/+/).filter(Boolean)
    : value.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new WorkerError("path_traversal", "Parent path traversal is not allowed.");
  }
  return value === "" ? "." : value;
}

export async function canonicalizeRoot(
  candidate: string,
): Promise<string> {
  const root = await realpath(path.resolve(candidate)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new WorkerError("root_not_found", "The workspace directory does not exist.");
    }
    throw error;
  });
  const rootStat = await stat(root);
  if (!rootStat.isDirectory()) {
    throw new WorkerError("root_not_directory", "The exposed root must be a directory.");
  }

  const filesystemRoot = path.parse(root).root;
  const homes = await Promise.all(
    [os.homedir(), accountHomeDirectory()].map(async (home) =>
      await realpath(home).catch(() => path.resolve(home))
    ),
  );
  const isHomeDirectory = homes.some((home) => samePath(root, home));
  if (samePath(root, filesystemRoot) || isHomeDirectory) {
    const kind = isHomeDirectory ? "your home directory" : "a filesystem root";
    throw new WorkerError(
      "broad_root_refused",
      `The selected root is ${kind}, which Glossa will not expose. Choose a project directory instead.`,
    );
  }
  return root;
}

export class PathPolicy {
  private constructor(
    readonly root: string,
    private readonly allowGitMetadataChanges: boolean,
  ) {}

  static async create(
    candidate: string,
    { allowGitMetadataChanges = false } = {},
  ): Promise<PathPolicy> {
    return new PathPolicy(
      await canonicalizeRoot(candidate),
      allowGitMetadataChanges,
    );
  }

  /**
   * Git runs programs named by its own metadata, such as core.fsmonitor and
   * hooks, so changing that metadata is command execution. Pass canonical paths:
   * they resolve Windows short names such as GIT~1.
   */
  async refuseGitMetadataChange(
    target: string,
    kind: "file" | "directory",
  ): Promise<void> {
    if (this.allowGitMetadataChanges) return;
    const names = path.relative(this.root, target).split(path.sep).map(foldFileName);
    if (
      names.includes(".git") ||
      names.at(-1) === ".gitmodules" ||
      // Creating HEAD is what turns a prepared directory into a repository.
      (kind === "file" && names.at(-1) === "head")
    ) {
      throw gitMetadataError();
    }
    for (
      let directory = path.dirname(target);
      isWithin(this.root, directory);
      directory = path.dirname(directory)
    ) {
      if (await isGitDirectory(directory)) throw gitMetadataError();
    }
  }

  async resolveExisting(relativePath: string): Promise<string> {
    const lexical = this.resolveLexical(relativePath);
    await this.rejectLinkedComponents(lexical);
    const canonical = await realpath(lexical).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new WorkerError("path_not_found", "The requested path does not exist.");
      }
      throw error;
    });
    if (!isWithin(this.root, canonical)) {
      throw new WorkerError("path_escape", "The requested path escapes the exposed root.");
    }
    return canonical;
  }

  async resolveDiscoveredExisting(candidate: string): Promise<string> {
    const lexical = path.resolve(candidate);
    if (!isWithin(this.root, lexical)) {
      throw new WorkerError("path_escape", "The requested path escapes the exposed root.");
    }
    await this.rejectLinkedComponents(lexical);
    const canonical = await realpath(lexical).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new WorkerError("path_not_found", "The requested path does not exist.");
      }
      throw error;
    });
    if (!isWithin(this.root, canonical)) {
      throw new WorkerError("path_escape", "The requested path escapes the exposed root.");
    }
    return canonical;
  }

  async resolveWritableFile(relativePath: string): Promise<string> {
    const lexical = this.resolveLexical(relativePath);
    const parent = path.dirname(lexical);
    await this.rejectLinkedComponents(parent);
    const canonicalParent = await realpath(parent).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new WorkerError("parent_not_found", "The destination directory does not exist.");
      }
      throw error;
    });
    if (!isWithin(this.root, canonicalParent)) {
      throw new WorkerError("path_escape", "The destination escapes the exposed root.");
    }
    if (!(await stat(canonicalParent)).isDirectory()) {
      throw new WorkerError("not_directory", "The destination parent is not a directory.");
    }

    try {
      const targetStat = await lstat(lexical);
      if (targetStat.isSymbolicLink()) {
        throw new WorkerError("linked_path", "Writes through links are not allowed.");
      }
      if (targetStat.isDirectory()) {
        throw new WorkerError("not_file", "The destination is a directory.");
      }
      const canonicalTarget = await realpath(lexical);
      if (!isWithin(this.root, canonicalTarget)) {
        throw new WorkerError("path_escape", "The destination escapes the exposed root.");
      }
      return canonicalTarget;
    } catch (error) {
      if (error instanceof WorkerError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    return path.join(canonicalParent, path.basename(lexical));
  }

  async resolveWritableDirectory(
    relativePath: string,
    recursive: boolean,
  ): Promise<{ target: string; exists: boolean }> {
    const lexical = this.resolveLexical(relativePath);
    await this.rejectLinkedComponents(lexical);
    try {
      const targetStat = await lstat(lexical);
      if (targetStat.isSymbolicLink()) {
        throw new WorkerError("linked_path", "Directory creation through links is not allowed.");
      }
      if (!targetStat.isDirectory()) {
        throw new WorkerError("not_directory", "The destination is not a directory.");
      }
      const canonicalTarget = await realpath(lexical);
      if (!isWithin(this.root, canonicalTarget)) {
        throw new WorkerError("path_escape", "The destination escapes the exposed root.");
      }
      return { target: canonicalTarget, exists: true };
    } catch (error) {
      if (error instanceof WorkerError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (!recursive) {
      const parent = path.dirname(lexical);
      await this.rejectLinkedComponents(parent);
      const canonicalParent = await realpath(parent).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            throw new WorkerError(
              "parent_not_found",
              "The destination directory does not exist.",
            );
          }
          throw error;
        },
      );
      if (!isWithin(this.root, canonicalParent)) {
        throw new WorkerError("path_escape", "The destination escapes the exposed root.");
      }
      if (!(await stat(canonicalParent)).isDirectory()) {
        throw new WorkerError("not_directory", "The destination parent is not a directory.");
      }
      return {
        target: path.join(canonicalParent, path.basename(lexical)),
        exists: false,
      };
    }

    let existingAncestor = path.dirname(lexical);
    while (!samePath(existingAncestor, this.root)) {
      try {
        await this.rejectLinkedComponents(existingAncestor);
        const canonicalAncestor = await realpath(existingAncestor);
        if (!isWithin(this.root, canonicalAncestor)) {
          throw new WorkerError("path_escape", "The destination escapes the exposed root.");
        }
        if (!(await stat(canonicalAncestor)).isDirectory()) {
          throw new WorkerError("not_directory", "The destination parent is not a directory.");
        }
        return {
          target: path.join(
            canonicalAncestor,
            path.relative(existingAncestor, lexical),
          ),
          exists: false,
        };
      } catch (error) {
        if (error instanceof WorkerError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      existingAncestor = path.dirname(existingAncestor);
    }
    return { target: lexical, exists: false };
  }

  async resolveVacantPath(relativePath: string): Promise<string> {
    const lexical = this.resolveLexical(relativePath);
    const parent = path.dirname(lexical);
    await this.rejectLinkedComponents(parent);
    const canonicalParent = await realpath(parent).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          throw new WorkerError(
            "parent_not_found",
            "The destination directory does not exist.",
          );
        }
        throw error;
      },
    );
    if (!isWithin(this.root, canonicalParent)) {
      throw new WorkerError("path_escape", "The destination escapes the exposed root.");
    }
    if (!(await stat(canonicalParent)).isDirectory()) {
      throw new WorkerError("not_directory", "The destination parent is not a directory.");
    }
    try {
      await lstat(lexical);
      throw new WorkerError(
        "destination_exists",
        "The destination already exists.",
      );
    } catch (error) {
      if (error instanceof WorkerError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return path.join(canonicalParent, path.basename(lexical));
  }

  private resolveLexical(relativePath: string): string {
    const validated = validateRelativePath(relativePath);
    const candidate = path.resolve(this.root, validated);
    if (!isWithin(this.root, candidate)) {
      throw new WorkerError("path_escape", "The requested path escapes the exposed root.");
    }
    return candidate;
  }

  private async rejectLinkedComponents(candidate: string): Promise<void> {
    if (!isWithin(this.root, candidate)) {
      throw new WorkerError("path_escape", "The requested path escapes the exposed root.");
    }
    const relative = path.relative(this.root, candidate);
    if (!relative) return;
    let current = this.root;
    for (const segment of relative.split(path.sep)) {
      current = path.join(current, segment);
      try {
        const currentStat = await lstat(current);
        if (currentStat.isSymbolicLink()) {
          throw new WorkerError(
            "linked_path",
            "Symlink and junction paths are not allowed.",
          );
        }
      } catch (error) {
        if (error instanceof WorkerError) throw error;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
    }
  }
}
