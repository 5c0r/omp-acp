import * as fs from "node:fs/promises";
import * as path from "node:path";

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function assertNoSymlinksAlongPath(root: string, target: string): Promise<void> {
	const rel = path.relative(root, target);
	const segments = rel.split(path.sep).filter(Boolean);
	let current = root;

	for (const segment of segments) {
		current = path.join(current, segment);
		try {
			const info = await fs.lstat(current);
			if (info.isSymbolicLink()) {
				throw new Error(`Refusing to stage file through symlink: ${current}`);
			}
		} catch (error) {
			if (isEnoent(error)) return;
			throw error;
		}
	}
}

export async function stageServerFiles(
	stateDir: string,
	stageFiles: Record<string, string> | undefined,
): Promise<string[]> {
	if (!stageFiles) return [];
	const entries = Object.entries(stageFiles);
	if (entries.length === 0) return [];

	const root = path.resolve(stateDir);
	const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;

	await fs.mkdir(root, { recursive: true, mode: 0o700 });
	const rootStat = await fs.lstat(root);
	if (rootStat.isSymbolicLink()) {
		throw new Error(`Refusing to stage files into symlinked stateDir: ${root}`);
	}

	const stagedPaths: string[] = [];

	for (const [relPath, content] of entries) {
		if (!relPath || relPath.trim().length === 0) {
			throw new Error("stageFiles path must not be empty");
		}
		if (relPath.includes("\0")) {
			throw new Error(`stageFiles path contains NUL byte: ${JSON.stringify(relPath)}`);
		}
		if (path.isAbsolute(relPath)) {
			throw new Error(`stageFiles path must be relative: ${relPath}`);
		}

		const target = path.resolve(root, relPath);
		if (target === root || !target.startsWith(rootPrefix)) {
			throw new Error(`stageFiles path escapes stateDir: ${relPath}`);
		}

		await assertNoSymlinksAlongPath(root, target);
		await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });

		const desired = Buffer.from(content, "utf8");
		let needsWrite = true;
		try {
			const existingStat = await fs.lstat(target);
			if (existingStat.isSymbolicLink()) {
				throw new Error(`Refusing to overwrite symlink: ${target}`);
			}
			if (existingStat.isFile()) {
				const existing = await fs.readFile(target);
				if (existing.length === desired.length && existing.every((b, idx) => b === desired[idx])) {
					needsWrite = false;
				}
			}
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}

		if (needsWrite) {
			await fs.writeFile(target, desired, { mode: 0o600 });
		}
		stagedPaths.push(target);
	}

	return stagedPaths;
}
