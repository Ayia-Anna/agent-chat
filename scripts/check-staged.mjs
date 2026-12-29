// Check the index, including partially staged files. Never rewrite the worktree.
import { execFileSync } from 'node:child_process';
import { ESLint } from 'eslint';
import * as prettier from 'prettier';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const paths = git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z')
  .split('\0')
  .filter((p) => /^(apps\/web\/src|packages\/[^/]+\/src|plugins|scripts|tests)\/.*\.(tsx?|m?js)$/.test(p));
const eslint = new ESLint();
const formatter = await eslint.loadFormatter('stylish');
for (const filePath of paths) {
  if (await eslint.isPathIgnored(filePath)) continue;
  const text = git('show', ':' + filePath);
  const results = await eslint.lintText(text, { filePath });
  if (results.some((r) => r.errorCount || r.warningCount)) {
    console.error(await formatter.format(results));
    process.exitCode = 1;
  }
  const options = await prettier.resolveConfig(filePath);
  if (!(await prettier.check(text, { ...options, filepath: filePath }))) {
    console.error('请格式化并重新暂存 ' + filePath);
    process.exitCode = 1;
  }
}
